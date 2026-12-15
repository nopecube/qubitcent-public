import './header.ts';
import { batchSize } from './lib/batch-size.ts';
import './site.css';
import { onText, type Strings } from './text.ts';
import { evaluate, sizes, scenario, shareUrl } from './lib/scenario.ts';

const el = (id: string) => document.getElementById(id)!;
const loss = el('loss') as HTMLInputElement;
const board = el('quorum');
const dots = board.querySelector('.dots')!;
const manual = el('manual');
const less = el('less') as HTMLButtonElement;
const more = el('more') as HTMLButtonElement;
const initial = scenario(location.hash) ?? { total: 64, offline: 21 };
let total = initial.total;
let strings: Strings;
let revision = 0;
const radios = sizes.map(n => {
  const label = document.createElement('label');
  const radio = document.createElement('input');
  radio.type = 'radio';
  radio.name = 'size';
  radio.autocomplete = 'off';
  radio.value = String(n);
  radio.addEventListener('change', () => setSize(n, Math.min(n, loss.valueAsNumber)));
  label.append(radio, String(n));
  el('choices').append(label);
  return radio;
});

function draw() {
  revision++;
  manual.hidden = true;
  el('copied').textContent = '';
  const offline = loss.valueAsNumber;
  const result = evaluate(total, offline);
  less.disabled = offline === 0;
  more.disabled = offline === total;
  board.classList.toggle('stopped', !result.enough);
  el('gauge-size').textContent = '/' + total;
  el('gauge-votes').textContent = String(result.available);
  board.querySelector('.limit')!.setAttribute('transform', 'rotate(' + (360 * result.needed / total) + ' 150 150)');
  el('online').textContent = String(result.available);
  el('lost').textContent = String(offline);
  el('needed').textContent = String(result.needed);
  el('result').textContent = result.enough ? strings.enough : strings.short;
  el('result').classList.toggle('short', !result.enough);
  el('threshold').textContent = result.available === result.needed ? strings.oneMore : '';
  Array.from(dots.children).forEach((dot, i) => dot.classList.toggle('out', i >= result.available));
}
function setSize(n: number, offline: number) {
  total = n;
  loss.max = String(n);
  loss.value = String(offline);
  for (const radio of radios) radio.checked = Number(radio.value) === n;
  dots.replaceChildren(...Array.from({ length: total }, (_, i) => {
    const mark = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    const arc = 360 / total;
    const half = (arc - 1.35) * Math.PI / 360;
    const x = 124 * Math.sin(half);
    const y = 150 - 124 * Math.cos(half);
    mark.setAttribute('d', 'M' + (150 - x) + ' ' + y + 'A124 124 0 0 1 ' + (150 + x) + ' ' + y);
    mark.setAttribute('transform', 'rotate(' + (arc * (i + .5)) + ' 150 150)');
    return mark;
  }));
  draw();
}
function applyLink() {
  const example = scenario(location.hash);
  if (example) {
    setSize(example.total, example.offline);
    board.scrollIntoView();
  }
}
loss.addEventListener('input', draw);
less.addEventListener('click', () => { loss.stepDown(); draw(); });
more.addEventListener('click', () => { loss.stepUp(); draw(); });
el('share').addEventListener('click', () => { void share(); });
// A refused clipboard falls back to a selectable field inside share.
async function share(): Promise<void> {
  const link = shareUrl(location.origin, total, loss.valueAsNumber);
  const version = ++revision;
  manual.hidden = true;
  el('copied').textContent = '';
  try {
    await navigator.clipboard.writeText(link);
    if (version === revision) el('copied').textContent = strings.copied;
  } catch {
    if (version !== revision) return;
    manual.hidden = false;
    const input = manual.querySelector('input')!;
    input.value = link;
    input.select();
  }
}

const recipients = el('recipients') as HTMLInputElement;
const first = el('first') as HTMLInputElement;
function compare() {
  const n = recipients.valueAsNumber;
  const { singles, batch, saved } = batchSize(n, first.checked);
  const lang = document.documentElement.lang;
  const format = new Intl.NumberFormat(lang);
  const percent = new Intl.NumberFormat(lang, { style: 'percent', maximumFractionDigits: 2 });
  el('quantity').textContent = format.format(n);
  el('singles').textContent = format.format(singles) + ' B';
  el('together').textContent = format.format(batch) + ' B';
  el('saved').textContent = percent.format(saved / 100);
  el('segment').style.width = (100 * batch / singles) + '%';
}
recipients.addEventListener('input', compare);
first.addEventListener('change', compare);
el('batch-controls').hidden = false;
window.addEventListener('pageshow', () => {
  compare();
  setSize(total, Math.min(total, loss.valueAsNumber));
});

onText(labels => {
  strings = labels;
  compare();
  const format = new Intl.NumberFormat(document.documentElement.lang);
  document.querySelectorAll<SVGElement>('.traffic svg').forEach(bar => {
    const { snapshot, peers } = bar.dataset;
    bar.setAttribute('aria-label', labels.snapshot + ' ' + format.format(Number(snapshot)) +
      ' MB, ' + labels.peerData + ' ' + format.format(Number(peers)) + ' MB');
  });
  el('count').textContent = format.format(17612);
  el('reduction').textContent = format.format(32.93);
  draw();
});
setSize(initial.total, initial.offline);
board.hidden = false;
window.addEventListener('hashchange', applyLink);
applyLink();

// The poster is usable before JavaScript, on a slow connection or without WebGL.
const art = document.querySelector<HTMLElement>('.art')!;
const motion = document.querySelector<HTMLButtonElement>('.motion')!;
const reduce = matchMedia('(prefers-reduced-motion: reduce)');
const connection = (navigator as Navigator & { connection?: { saveData: boolean } }).connection;
function enhance() {
  if (reduce.matches || connection?.saveData || !window.IntersectionObserver) return;
  const observer = new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    observer.disconnect();
    const start = async () => {
      if (reduce.matches || art.dataset.knotReady) return;
      const { mountKnot } = await import('./knot.ts');
      const scene = mountKnot(art);
      if (!scene) return;
      motion.hidden = false;
      motion.onclick = () => {
        const pause = motion.classList.toggle('paused');
        if (pause) scene.pause();
        else scene.resume();
        const key = pause ? 'playMotion' : 'pauseMotion';
        motion.dataset.aria = key;
        motion.setAttribute('aria-label', strings[key]);
      };
      if (motion.classList.contains('paused')) scene.pause();
    };
    const load = () => { void start().catch(() => { motion.hidden = true; }); };
    if ('requestIdleCallback' in window) requestIdleCallback(load, { timeout: 1500 });
    else setTimeout(load, 100);
  });
  observer.observe(art);
  reduce.addEventListener('change', () => observer.disconnect(), { once: true });
}
reduce.addEventListener('change', enhance);
if (document.readyState === 'complete') enhance();
else window.addEventListener('load', enhance, { once: true });
