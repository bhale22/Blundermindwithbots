# Writes test/fixtures/stoat-variants.json.gz from StoatBot's encoder (the reference).
#   python tools/variants/make-fixtures.py <StoatBot folder>
import gzip, json, random, sys
sys.path.insert(0, sys.argv[1] if len(sys.argv) > 1 else "../StoatBot")
import chess, numpy as np
from stoatbot import encode

out = []
for key in encode.VARIANTS:
    rng = random.Random(encode.VARIANTS[key][0] + 7)
    for game in range(14):
        fen = chess.Board.from_chess960_pos(rng.randrange(960)).fen() if key == "chess960" else "startpos"
        board = encode.new_board(key, fen)
        hist, moves_played, checks = [board.copy(stack=False)], [], []
        while not board.is_game_over() and len(moves_played) < 120:
            moves = list(board.legal_moves)
            special = [m for m in moves if m.drop or m.promotion or board.is_castling(m) or board.is_en_passant(m)
                       or board.gives_check(m)]
            if rng.random() < 0.06 or (special and rng.random() < 0.05):
                times = dict(base=180, inc=2, own=rng.randrange(1, 180), opp=rng.randrange(1, 180),
                             recent=[rng.randrange(0, 9) for _ in range(rng.randrange(8))])
                T = encode.tokens(hist, key, 133, **times).ravel()
                nz = np.flatnonzero(T)
                checks.append({"ply": len(moves_played), "clocks": times, "at": nz.tolist(),
                               "v": [round(float(x), 5) for x in T[nz]],
                               "moves": {m.uci(): encode.move_index(board, m) for m in moves}})
            move = rng.choice(special if special and rng.random() < 0.5 else moves)
            board.push(move)
            moves_played.append(move.uci())
            hist.append(board.copy(stack=False))
        out.append({"variant": key, "fen": None if fen == "startpos" else fen, "moves": moves_played, "checks": checks,
                    "over": board.is_game_over()})
data = json.dumps(out, separators=(",", ":")).encode()
with open("test/fixtures/stoat-variants.json.gz", "wb") as f:
    f.write(gzip.compress(data, 9, mtime=0))
print(len(out), "games,", sum(len(g["checks"]) for g in out), "positions,", len(data) // 1024, "KB unpacked")
