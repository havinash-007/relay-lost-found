// Animated Grid Pattern, adapted for Relay from Magic UI's 21st.dev component.
// https://21st.dev/community/components/magicui/animated-grid-pattern
export function mountAnimatedGrid(container) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  svg.setAttribute('aria-hidden', 'true');
  const layers = Array.from({ length: 24 }, (_, index) => {
    const square = document.createElementNS(ns, 'rect');
    square.setAttribute('width', '31');
    square.setAttribute('height', '31');
    square.setAttribute('class', 'grid-cell grid-phase-' + index % 6);
    svg.append(square);
    return square;
  });
  container.append(svg);
  const layout = () => {
    const columns = Math.max(1, Math.ceil(container.clientWidth / 32));
    const rows = Math.max(1, Math.ceil(container.clientHeight / 32));
    layers.forEach((square, index) => {
      square.setAttribute('x', String(((index * 7 + Math.floor(index / 3)) % columns) * 32 + 1));
      square.setAttribute('y', String(((index * 5 + Math.floor(index / 4)) % rows) * 32 + 1));
    });
  };
  new ResizeObserver(layout).observe(container);
  layout();
}
