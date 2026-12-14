import Tile from "../Tile/Tile.jsx";

const Boarder = ({ letters = '', positions = [], onTileClick, onTileMouseDown, onTileMouseEnter, onTileTouchStart, onTilePointerDown }) => {
  const tiles = letters && letters.length === 25
    ? letters.split('').map(letter => letter.toUpperCase())
    : Array(25).fill(null);

  const renderTile = (i) => {
    const isPart = positions.includes(i);
    return (
      <Tile
        key={i}
        value={tiles[i]}
        part={isPart}
        index={i}
        onClick={onTileClick}
        onMouseDown={onTileMouseDown}
        onMouseEnter={onTileMouseEnter}
        onTouchStart={onTileTouchStart}
        onPointerDown={onTilePointerDown}
      />
    );
  };

  const rows = [];
  for (let i = 0; i < 5; i++) {
    const rowTiles = [];
    for (let j = 0; j < 5; j++) {
      const tileIndex = i * 5 + j;
      rowTiles.push(renderTile(tileIndex));
    }
    rows.push(
      <div key={i} className="board-row">
        {rowTiles}
      </div>
    );
  }

  return (
    <div className="app" style={{ backgroundColor: 'transparent' }} onDragStart={(e) => e.preventDefault()}>
      <div className="board-container" onDragStart={(e) => e.preventDefault()}>
        {rows}
      </div>
    </div>
  );
};

export default Boarder;
