export function swallowNextClick(events: EventTarget = window) {
  const swallow = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  events.addEventListener('click', swallow, { capture: true, once: true });
  setTimeout(() => events.removeEventListener('click', swallow, { capture: true }), 0);
}
