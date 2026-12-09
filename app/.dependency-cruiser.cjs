const renderer = '^(ui|trial/ui|web/src)/';

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'Disallow circular dependencies across all production modules.',
      from: {},
      to: {circular: true},
    },
    {
      name: 'core-no-upward-dependency',
      severity: 'error',
      comment: 'Core kernel must never depend on the desktop host, either UI, trial, local-ipc, plugins, or tools.',
      from: {path: '^core/'},
      to: {path: '^(desktop|ui|web|trial|local-ipc|plugins|\\.{2}/tools)/'},
    },
    {
      name: 'renderer-no-host-runtime',
      severity: 'error',
      comment: 'Renderer code accesses desktop and core services through preload.',
      from: {path: renderer},
      to: {
        path: [
          '^(core|desktop|local-ipc|plugins|\\.\\./tools)/',
          '^trial/(?!ui/)',
          '(^|/)node_modules/electron(/|$)',
          '^electron(/|$)',
        ],
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'renderer-no-node-builtins',
      severity: 'error',
      comment: 'Renderer code must use browser APIs.',
      from: {path: renderer},
      to: {dependencyTypes: ['core'], dependencyTypesNot: ['type-only']},
    },
    {
      name: 'desktop-no-tools-dependency',
      severity: 'error',
      comment:
        'Desktop hosts and trial runtime must never depend on ../tools; verification drivers invert control from tools/.',
      from: {path: '^(desktop|trial)/'},
      to: {path: '^\\.\\./tools/'},
    },
    {
      name: 'core-kernel-no-optional-feature-leak',
      severity: 'error',
      comment: 'Core kernel must never statically import optional feature slices or optional business modules.',
      from: {
        path: '^core/',
        pathNot:
          '^core/(features/|bili-|web-|reading-plan|study-draft|onebot|proactive-contact|contact-|group-simulation)',
      },
      to: {
        path: '^core/(features/|bili-|web-|reading-plan|study-draft|onebot|proactive-contact|contact-|group-simulation)',
      },
    },
  ],
  options: {
    doNotFollow: {path: ['node_modules', '^test', '^\\.\\./tools']},
    exclude: {path: ['^test', '(^|/)__tests__/']},
    moduleSystems: ['es6', 'cjs'],
    combinedDependencies: true,
    tsConfig: {fileName: 'web/tsconfig.json'},
    tsPreCompilationDeps: 'specify',
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
      extensions: ['.mjs', '.js', '.cjs', '.json', '.mts', '.ts', '.tsx', '.vue', '.d.ts'],
    },
  },
};
