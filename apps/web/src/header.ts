import './text.ts';
import './base.css';

const menu = document.querySelector<HTMLButtonElement>('#menu')!;
const nav = document.querySelector<HTMLElement>('#nav')!;
function setOpen(open: boolean) {
  menu.setAttribute('aria-expanded', String(open));
  nav.classList.toggle('expanded', open);
}
menu.addEventListener('click', () => {
  const open = menu.getAttribute('aria-expanded') !== 'true';
  setOpen(open);
  if (open) nav.querySelector('a')?.focus();
});
document.addEventListener('click', event => {
  if (event.target instanceof Node && !menu.contains(event.target)) setOpen(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && menu.getAttribute('aria-expanded') === 'true') {
    setOpen(false);
    menu.focus();
  }
});
document.addEventListener('focusin', event => {
  if (event.target instanceof Node && !menu.contains(event.target) && !nav.contains(event.target)) setOpen(false);
});
