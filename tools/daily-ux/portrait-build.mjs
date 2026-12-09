// Retain the original main-page IPC origin and argument checks. The renderer
// requests a native chooser, never supplies a filesystem path.
export function applyPortraitCommands(source) {
  const replace = (before, after) => {
    const index = source.indexOf(before);
    if (index < 0 || source.indexOf(before, index + 1) >= 0) throw new Error('换头像：桌面指令锚点发生变化。');
    source = source.slice(0, index) + after + source.slice(index + before.length);
  };
  const nl = source.includes('\r\n') ? '\r\n' : '\n';
  replace('// Native main validates frame origin and argument limits before dispatch.',
    "import {createPortraitService} from './portrait-service.mjs';" + nl + '// Native main validates frame origin and argument limits before dispatch.');
  replace('const attachments=new Map();return async(action,args)=>{',
    'const attachments=new Map(),portraits=createPortraitService({studio,dialog,window});return async(action,args)=>{');
  replace("case'snapshot':result=studio.snapshot();break;", [
    "case'snapshot':result={...studio.snapshot(),portraits:portraits.summary()};break;",
    "case'portraits.read':result=portraits.read(args);break;",
    "case'portraits.pick':result=await portraits.pick(args);break;",
    "case'portraits.save':result=portraits.save(args);break;",
    "case'portraits.restore':result=portraits.restore(args);break;",
    "case'portraits.discard':result=portraits.discard(args);break;",
  ].join(nl + '      '));
  return source;
}
