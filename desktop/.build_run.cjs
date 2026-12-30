const { spawn } = require('child_process');
const appDir = __dirname;
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const child = spawn(npm, ['run', 'build'], { cwd: appDir, stdio: 'inherit' });
child.on('exit', (code) => { console.log('BUILD EXIT', code); process.exitCode = code || 0; });
