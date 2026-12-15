// The complete text and navigation remain available without scripting.
const printButton = document.querySelector<HTMLButtonElement>('#print')!;
printButton.hidden = false;
printButton.addEventListener('click', () => window.print());

const chapters = document.querySelector<HTMLDetailsElement>('#chapters')!;
const narrow = window.matchMedia('(max-width: 54rem)');
function adaptIndex() {
  chapters.open = !narrow.matches;
}
adaptIndex();
narrow.addEventListener('change', adaptIndex);
const entries = Array.from(chapters.querySelectorAll('a'), link => ({
  link, target: document.getElementById(link.hash.slice(1))!,
}));
let pending = false;
function highlight() {
  pending = false;
  const last = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
  const current = last ? entries.at(-1) : entries.findLast(e => e.target.getBoundingClientRect().top <= 100);
  for (const entry of entries) {
    if (entry === current) entry.link.setAttribute('aria-current', 'location');
    else entry.link.removeAttribute('aria-current');
  }
}
function schedule() {
  if (!pending) requestAnimationFrame(highlight);
  pending = true;
}
window.addEventListener('scroll', schedule, { passive: true });
window.addEventListener('resize', schedule);
window.addEventListener('pageshow', schedule);
void document.fonts.ready.then(schedule);
highlight();
