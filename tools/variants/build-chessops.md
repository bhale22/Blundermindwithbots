# variants/chessops.js

chessops 0.15.2 bundled into one script. In an empty folder:

    npm i chessops@0.15.2 esbuild

`entry.js`:

    export { SquareSet } from 'chessops';
    export { defaultPosition, setupPosition } from 'chessops/variant';
    export { parseFen, makeFen } from 'chessops/fen';
    export { makeSan } from 'chessops/san';

Then:

    npx esbuild entry.js --bundle --format=iife --global-name=chessops --target=es2019 --legal-comments=inline --banner:js="/*! chessops 0.15.2 (with @badrap/result), GPL-3.0-or-later, https://github.com/niklasf/chessops -- bundled unmodified; rebuild: tools/variants/build-chessops.md */" --footer:js="if(typeof module!=='undefined')module.exports=chessops;" --outfile=chessops.js
