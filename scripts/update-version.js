#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

// Read version from root package.json
const rootPackageJsonPath = path.join(__dirname, '..', 'package.json');
const rootPackageJson = JSON.parse(fs.readFileSync(rootPackageJsonPath, 'utf8'));
const version = rootPackageJson.version;

console.log(`Updating all files to version: ${version}`);

// Parse semantic version
const versionParts = version.split('.');
const major = parseInt(versionParts[0]);
const minor = parseInt(versionParts[1]);
const patch = parseInt(versionParts[2]);

// Update vss-extension.json
const vssExtensionPath = path.join(__dirname, '..', 'vss-extension.json');
const vssExtension = JSON.parse(fs.readFileSync(vssExtensionPath, 'utf8'));
vssExtension.version = version;
fs.writeFileSync(vssExtensionPath, JSON.stringify(vssExtension, null, 2) + '\n');
console.log(`Updated vss-extension.json to version ${version}`);

// Update ai-code-review/task.json
const taskJsonPath = path.join(__dirname, '..', 'ai-code-review', 'task.json');
const taskJson = JSON.parse(fs.readFileSync(taskJsonPath, 'utf8'));
taskJson.version = {
    Major: major,
    Minor: minor,
    Patch: patch
};
fs.writeFileSync(taskJsonPath, JSON.stringify(taskJson, null, 4) + '\n');
console.log(`Updated ai-code-review/task.json to version ${major}.${minor}.${patch}`);

// Update ai-code-review/main.ts
const mainTsPath = path.join(__dirname, '..', 'ai-code-review', 'main.ts');
let mainTsContent = fs.readFileSync(mainTsPath, 'utf8');
mainTsContent = mainTsContent.replace(
    /const extensionVersion = '[^']+';/,
    `const extensionVersion = '${version}';`
);
fs.writeFileSync(mainTsPath, mainTsContent);
console.log(`Updated ai-code-review/main.ts to version ${version}`);

// Update ai-code-review/package.json if it exists
const aiPackageJsonPath = path.join(__dirname, '..', 'ai-code-review', 'package.json');
if (fs.existsSync(aiPackageJsonPath)) {
    const aiPackageJson = JSON.parse(fs.readFileSync(aiPackageJsonPath, 'utf8'));
    aiPackageJson.version = version;
    fs.writeFileSync(aiPackageJsonPath, JSON.stringify(aiPackageJson, null, 2) + '\n');
    console.log(`Updated ai-code-review/package.json to version ${version}`);
}

console.log(`✅ All files updated to version ${version}`);
