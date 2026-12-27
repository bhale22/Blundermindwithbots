// ── Set up a position ───────────────────────────────────────────────────────
// Move, add and remove pieces by hand, then play from there: on this board,
// against a bot, or with a friend. A transparent layer over the board takes
// the pointer while editing, so the move handlers in 30-board-ui.js never see
// it and need to know nothing about this mode (indActive turns the overlays
// off, resetGame closes the editor if a game starts some other way).
var _pe = null;   // var: indActive() asks peActive() before this line has run

function peActive(){ return !!_pe; }

function peOpen(){
  if(_pe) return;
  if((typeof _isLiveGame==='function'&&_isLiveGame()) ||
     (typeof mpRoomId!=='undefined'&&mpRoomId) ||
     (typeof lichessHostTab==='function'&&lichessHostTab())){
    alert('Finish or leave the current game first.');
    return;
  }
  if(typeof inReplay!=='undefined'&&inReplay) _exitReplayKeepBoard();   // edit what is on screen
  cancelReset(); cancelPremove(); clearPreview();
  _pe = { saved: board, lastFrom: lastMoveFrom, lastTo: lastMoveTo, tool: null, drag: null };
  board = Object.assign({}, board);
  selSq=-1; legalMoves=[]; hoverSq=-1; dragFrom=-1; dragMoved=false;
  lastMoveFrom=-1; lastMoveTo=-1;
  _peBuild();
  document.getElementById('peTurn').value = turn;
  indApply();
  _peRedraw();
  _pePlace();
  window.addEventListener('resize', _pePlace);
}

// Put the board back as it was. Also the first half of applying a position.
function peClose(){
  if(!_pe) return;
  board = _pe.saved; lastMoveFrom = _pe.lastFrom; lastMoveTo = _pe.lastTo;
  _pe = null;
  ['peLayer','pePanel','peGhost'].forEach(function(id){
    const e=document.getElementById(id); if(e) e.remove();
  });
  window.removeEventListener('resize', _pePlace);
  atkMap=buildAtk(board);
  indApply();
  render();
}

function _peGlyph(code){
  const white = code[0]==='w';
  return '<span style="color:'+(white?'#fff':'#111')+';text-shadow:'+
    (white?'0 0 2px #000,0 0 2px #000':'0 0 2px #fff,0 0 2px #fff')+';">'+UNI_SOLID[code]+'</span>';
}

function _peBuild(){
  const layer=document.createElement('div');
  layer.id='peLayer';
  layer.style.cssText='position:absolute;z-index:40;touch-action:none;cursor:pointer;';
  cv.parentElement.style.position='relative';
  cv.parentElement.appendChild(layer);
  layer.addEventListener('pointerdown', _peDown);
  layer.addEventListener('pointermove', _peMove);
  layer.addEventListener('pointerup', _peUp);
  layer.addEventListener('pointercancel', _peCancelDrag);
  layer.addEventListener('contextmenu', function(e){ e.preventDefault(); });

  const btn = 'font:inherit;font-size:12px;padding:7px 10px;border-radius:6px;cursor:pointer;'+
    'border:1px solid var(--border);background:var(--bg-panel2);color:var(--text-primary);';
  const palette = ['w','b'].map(function(c){
    return ['K','Q','R','B','N','P'].map(function(p){
      return '<button type="button" data-pe="'+c+p+'" style="'+btn+'padding:2px 0;font-size:26px;line-height:1.2;">'+
        _peGlyph(c+p)+'</button>';
    }).join('');
  }).join('');
  const act = function(label, fn, extra){
    return '<button type="button" onclick="'+fn+'" style="'+btn+(extra||'')+'">'+label+'</button>';
  };
  const panel=document.createElement('div');
  panel.id='pePanel';
  panel.style.cssText='position:fixed;z-index:400;box-sizing:border-box;width:300px;overflow-y:auto;'+
    'padding:12px;border-radius:10px;border:1px solid var(--border);background:var(--bg-panel);'+
    'color:var(--text-primary);box-shadow:0 6px 24px rgba(0,0,0,0.35);display:flex;flex-direction:column;gap:8px;';
  panel.innerHTML =
    '<div style="font-weight:600;font-size:14px;">Set up a position</div>'+
    '<div style="font-size:11px;color:var(--text-secondary);">Drag pieces to move them; drag one off the board to remove it. '+
      'To add one, pick it here and tap a square.</div>'+
    '<div style="display:grid;grid-template-columns:repeat(6,1fr);gap:4px;">'+palette+'</div>'+
    '<div style="display:flex;gap:6px;">'+
      '<button type="button" data-pe="x" style="'+btn+'flex:1;">✕ Erase</button>'+
      act('Clear board','peClearBoard()','flex:1;')+
      act('Start position','peStartBoard()','flex:1;')+
    '</div>'+
    '<select id="peTurn" style="'+btn+'"><option value="w">White to move</option>'+
      '<option value="b">Black to move</option></select>'+
    '<div id="peError" style="display:none;font-size:12px;color:#c03030;"></div>'+
    act('▶ Play it here','peApply(\'here\')','background:#22a85a;border-color:#22a85a;color:#fff;font-weight:600;')+
    '<div style="display:flex;gap:6px;">'+
      act('🤖 Play a bot','peApply(\'bot\')','flex:1;')+
      act('🔗 Invite a friend','peApply(\'invite\')','flex:1;')+
      act('Cancel','peClose()','flex:1;')+
    '</div>';
  panel.addEventListener('click', function(e){
    const b=e.target.closest('[data-pe]'); if(!b) return;
    _pe.tool = (_pe.tool===b.dataset.pe) ? null : b.dataset.pe;
    panel.querySelectorAll('[data-pe]').forEach(function(x){
      x.style.outline = x.dataset.pe===_pe.tool ? '3px solid var(--accent)' : 'none';
    });
  });
  document.body.appendChild(panel);
}

// Beside the board where there is room, otherwise along the bottom of the
// screen with the board scrolled to the top of it.
function _pePlace(){
  if(!_pe) return;
  const layer=document.getElementById('peLayer'), panel=document.getElementById('pePanel');
  layer.style.left=cv.offsetLeft+'px'; layer.style.top=cv.offsetTop+'px';
  layer.style.width=cv.offsetWidth+'px'; layer.style.height=cv.offsetHeight+'px';
  const r=cv.getBoundingClientRect();
  if(window.innerWidth - r.right >= 324){
    panel.style.left=(r.right+14)+'px'; panel.style.right='auto';
    panel.style.top=Math.max(8,r.top)+'px'; panel.style.bottom='auto';
    panel.style.width='300px'; panel.style.maxHeight=(window.innerHeight-Math.max(8,r.top)-8)+'px';
  } else {
    panel.style.left='0'; panel.style.right='0'; panel.style.top='auto'; panel.style.bottom='0';
    panel.style.width='100%';
    cv.scrollIntoView({block:'start'});
    const below=window.innerHeight - cv.getBoundingClientRect().bottom - 4;
    panel.style.maxHeight=Math.max(220,below)+'px';
  }
  layer.style.left=cv.offsetLeft+'px'; layer.style.top=cv.offsetTop+'px';
}

function _peSquare(e){
  const r=cv.getBoundingClientRect();
  const x=e.clientX-r.left, y=e.clientY-r.top;
  if(x<0||y<0||x>=r.width||y>=r.height) return -1;
  return canvasToBoard({x:x, y:y});
}

function _peRedraw(){
  try{ atkMap=buildAtk(board); }catch(e){}   // a board mid-edit may have no king
  render();
  const err=document.getElementById('peError'); if(err) err.style.display='none';
}

function _peSet(sq, code){
  if(code==='x') delete board[sq];
  else board[sq]={color:code[0], piece:code[1]};
}

function _peDown(e){
  e.preventDefault();
  if(!_pe || e.button===2) return;
  const sq=_peSquare(e); if(sq<0) return;
  if(_pe.tool){
    // Tapping the chosen piece on itself takes it off again.
    const p=board[sq];
    _peSet(sq, (p && p.color+p.piece===_pe.tool) ? 'x' : _pe.tool);
    _peRedraw(); return;
  }
  const p=board[sq]; if(!p) return;
  _pe.drag={ from:sq, piece:p };
  delete board[sq];
  e.target.setPointerCapture(e.pointerId);
  const g=document.createElement('div');
  g.id='peGhost';
  g.style.cssText='position:fixed;z-index:500;pointer-events:none;transform:translate(-50%,-50%);line-height:1;'+
    'font-size:'+Math.round(cv.getBoundingClientRect().width/9)+'px;';
  g.innerHTML=_peGlyph(p.color+p.piece);
  document.body.appendChild(g);
  _peMove(e);
  _peRedraw();
}

function _peMove(e){
  if(!_pe||!_pe.drag) return;
  const g=document.getElementById('peGhost');
  if(g){ g.style.left=e.clientX+'px'; g.style.top=e.clientY+'px'; }
}

function _peUp(e){
  if(!_pe||!_pe.drag) return;
  const sq=_peSquare(e);
  if(sq>=0) board[sq]=_pe.drag.piece;   // off the board: it is removed
  _peEndDrag();
}

function _peCancelDrag(){
  if(!_pe||!_pe.drag) return;
  board[_pe.drag.from]=_pe.drag.piece;
  _peEndDrag();
}

function _peEndDrag(){
  _pe.drag=null;
  const g=document.getElementById('peGhost'); if(g) g.remove();
  _peRedraw();
}

function peClearBoard(){ board={}; _peRedraw(); }

function peStartBoard(){
  const t=turn, c=castling, ep=epSq;     // parseFen writes these; put them back
  board=parseFen(FENS[0]);
  turn=t; castling=c; epSq=ep;
  document.getElementById('peTurn').value='w';
  _peRedraw();
}

// Castling is allowed wherever a king and rook stand on their home squares.
function peFenFor(bd, side){
  const has=function(sq,c,p){ const x=bd[sq]; return !!x&&x.color===c&&x.piece===p; };
  let cst='';
  if(has(60,'w','K')){ if(has(63,'w','R')) cst+='K'; if(has(56,'w','R')) cst+='Q'; }
  if(has(4,'b','K')){ if(has(7,'b','R')) cst+='k'; if(has(0,'b','R')) cst+='q'; }
  const rows=[];
  for(let r=0;r<8;r++){
    let row='', empty=0;
    for(let c=0;c<8;c++){
      const p=bd[r*8+c];
      if(!p){ empty++; continue; }
      if(empty){ row+=empty; empty=0; }
      row+=p.color==='w'?p.piece:p.piece.toLowerCase();
    }
    rows.push(row+(empty||''));
  }
  return rows.join('/')+' '+side+' '+(cst||'-')+' - 0 1';
}

// Why this board cannot be played, or '' if it can.
function peProblem(bd, side){
  const all=Object.keys(bd).map(function(s){ return {sq:+s, p:bd[s]}; });
  for(const c of ['w','b']){
    const n=all.filter(function(x){ return x.p.piece==='K'&&x.p.color===c; }).length;
    if(n!==1) return (c==='w'?'White':'Black')+' needs exactly one king.';
  }
  if(all.some(function(x){ return x.p.piece==='P'&&(x.sq<8||x.sq>55); }))
    return 'Pawns cannot stand on the first or last rank.';
  const other=side==='w'?'b':'w';
  if(inCheck(bd,other))
    return (other==='w'?'White':'Black')+' is in check, so it has to be that side\'s move.';
  if(!allLegalMoves(bd,side,-1,{wK:false,wQ:false,bK:false,bQ:false}).length)
    return (side==='w'?'White':'Black')+' has no legal move here.';
  return '';
}

function peApply(how){
  if(!_pe) return;
  const side=document.getElementById('peTurn').value;
  const wasChess960=chess960;
  setChess960(false);
  const why=peProblem(board, side);
  if(why){
    setChess960(wasChess960);
    const err=document.getElementById('peError');
    err.textContent=why; err.style.display='block';
    return;
  }
  const fen=peFenFor(board, side);
  peClose();
  if(typeof botActive!=='undefined'&&botActive) botStop();   // a finished bot game
  window._pendingStartPos=null;
  resetGame();
  applyStartPosition(fen, []);
  updateActionBtn();
  if(how==='bot'){
    window._pendingStartPos={fen:fen, sans:[], base:null, chess960:false};
    openBotModal();
  } else if(how==='invite'){
    window._pendingStartPos={fen:fen, sans:[], base:null, chess960:false};
    openPanel('mpPanel');
    _mpRefreshStartPosBanner();
    mpShowStatus('Pick your colour, then Start Private Game — it will begin from your position.');
  }
}
