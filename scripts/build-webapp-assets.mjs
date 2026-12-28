import { readFile, writeFile } from 'node:fs/promises';
import { transformWithEsbuild } from 'vite';

const inputs = [
  'css/telegram-theme.css', 'css/app.css', 'css/forms.css',
  'css/shared-components.css', 'css/choices-telegram.css',
  'js/storage.ts', 'js/theme.js', 'js/validators.js', 'js/ui.js',
  'js/auth.js', 'js/api.js', 'js/app.js',
];

for (const input of inputs) {
  const path = 'frontend/webapp/static/' + input;
  // Only storage is a module. The other scripts share global class names.
  const { code } = await transformWithEsbuild(await readFile(path, 'utf8'), path, {
    target: 'safari14',
    minify: true,
    sourcemap: false,
    ...(input.endsWith('.ts') ? { format: 'iife' } : {}),
  });
  await writeFile(path.replace(/\.(js|ts|css)$/, input.endsWith('.css') ? '.min.css' : '.min.js'), code);
}
