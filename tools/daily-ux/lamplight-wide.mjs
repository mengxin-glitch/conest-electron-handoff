import {residenceLayout} from './residence-overlay.mjs';

export function applyLamplightWide(source) {
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const startup = `${newline}await safe(()=>refresh());`;
  const index = source.lastIndexOf(startup);
  if (index < 0 || source.indexOf(startup) !== index || source.slice(index + startup.length).trim()) {
    throw new Error('灯下小屋：找不到原启动锚点');
  }

  // Keep both layouts in the same renderer. Resizing changes geometry only.
  const layout = `
${residenceLayout.toString()}
let lamplightLayoutFrame = 0;
function syncLamplightWideLayout() {
  const mode = residenceLayout({
    width: innerWidth, height: innerHeight, outerWidth, outerHeight,
    workWidth: screen.availWidth, workHeight: screen.availHeight,
    fullscreen: !!document.fullscreenElement,
  });
  if (document.body.dataset.lamplightLayout === mode) return;
  const histories = [...document.querySelectorAll('[data-group-history], [data-daily-chat-history], .family-log')];
  const latest = histories.filter(log => log.scrollHeight - log.clientHeight - log.scrollTop <= 36);
  document.body.dataset.lamplightLayout = mode;
  for (const log of latest) log.scrollTop = log.scrollHeight;
}
function queueLamplightWideLayout() {
  if (lamplightLayoutFrame) return;
  lamplightLayoutFrame = requestAnimationFrame(() => {
    lamplightLayoutFrame = 0;
    syncLamplightWideLayout();
  });
}
syncLamplightWideLayout();
window.addEventListener('resize', queueLamplightWideLayout, {passive: true});
document.addEventListener('fullscreenchange', queueLamplightWideLayout);
`;
  return source.slice(0, index) + layout.replace(/\n/g, newline) + source.slice(index);
}
