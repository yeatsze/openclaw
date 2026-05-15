import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { isDirectPostinstallInvocation } from './scripts/postinstall-bundled-plugins.mjs';

console.log('process.argv[1]:', process.argv[1]);
console.log('import.meta.url:', import.meta.url);
console.log('isDirectPostinstallInvocation():', isDirectPostinstallInvocation());
