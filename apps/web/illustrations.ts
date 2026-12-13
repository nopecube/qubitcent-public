// Print-like, static line drawings. All protocol assertions remain in the adjacent text.
const repeat = (count: number, draw: (i: number) => string) => Array.from({ length: count }, (_, i) => draw(i)).join('');
const canvas = (content: string) => '<svg aria-hidden="true" class="etching" viewBox="0 0 320 152">' + content + '</svg>';

function dual() {
  return [-1, 1].map(side => '<g transform="translate(' + (160 + 37 * side) + ' 76) rotate(' + (side * 40) + ')">' +
    repeat(15, i => '<ellipse rx="' + (44 - 1.4 * i) + '" ry="66" transform="rotate(' + i * 2 * side + ')"/>') + '</g>').join('');
}
function consensus() {
  return '<g transform="translate(160 76)"><ellipse rx="108" ry="54"/>' + repeat(18, i => {
    const a = Math.PI * i / 9;
    const x = (108 * Math.cos(a)).toFixed(1);
    const y = (54 * Math.sin(a)).toFixed(1);
    return '<path d="M' + x + ' ' + y + 'L0 -16M' + x + ' ' + y + 'L0 18"/>' +
      '<circle cx="' + x + '" cy="' + y + '" r="4"/>';
  }) + '<path class="core" d="M0 -30L30 -16V16L0 30L-30 16V-16Z"/>' +
    '<path class="fold" d="M-30 -16L0 0L30 -16M0 0V30"/></g>';
}
function receipt() {
  return '<g transform="translate(160 76)">' + repeat(4, i => '<g transform="translate(0 ' + (33 - i * 22) + ')">' +
    '<path class="plate" d="M0 -39L90 0L0 39L-90 0Z"/>' +
    repeat(4, n => '<path d="M-89 ' + n + 'l89 39l89 -39"/>') + '</g>') +
    '<path class="seal" d="M-24 0l18 8l35 -16"/></g>';
}

export function illustrate(html: string) {
  const ribbon = repeat(32, i => '<path d="M0 ' + (16 + i * 3.7).toFixed(1) + ' C100 ' + (165 - i * 6) +
    ' 200 ' + (i * 7 - 38) + ' 320 ' + (128 - i * 3) + '"/>');
  return html.replace('<!--protocol-1-->', canvas(dual()))
    .replace('<!--dial-ticks-->', repeat(24, i => '<path d="M300 8.5v11" transform="rotate(' + (i * 15) + ' 300 300)"/>'))
    .replace('<!--protocol-2-->', canvas(consensus()))
    .replace('<!--protocol-3-->', canvas(receipt()))
    .replace('<!--community-art-->', canvas(ribbon));
}
