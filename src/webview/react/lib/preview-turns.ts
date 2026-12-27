/**
 * Scenes start one after another. Three starting together each take three times as long, so the
 * first picture on the card would come as late as the last.
 */
interface Waiting { start: () => void }
let line: Waiting[] = [];

/** Start when it is this one's turn. Call what it gives back once started, or no longer wanted. */
export function inTurn(start: () => void): () => void {
  const mine: Waiting = { start };
  line.push(mine);
  if (line[0] === mine) start();
  return () => {
    const wasFirst = line[0] === mine;
    if (!line.includes(mine)) return;
    line = line.filter((one) => one !== mine);
    if (wasFirst) line[0]?.start();
  };
}
