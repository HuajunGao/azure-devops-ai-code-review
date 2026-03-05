#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

// Get increment type from command line argument (patch, minor, major)
const incrementType = process.argv[2] || 'patch';

if (!['patch', 'minor', 'major'].includes(incrementType)) {
    console.error('Usage: node bump-version.js [patch|minor|major]');
    process.exit(1);
}

// Read current version from package.json
const packageJsonPath = path.join(__dirname, '..', 'package.json');
const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
const currentVersion = packageJson.version;

// Parse current version
const versionParts = currentVersion.split('.').map(Number);
let [major, minor, patch] = versionParts;

// Increment version based on type
switch (incrementType) {
    case 'major':
        major++;
        minor = 0;
        patch = 0;
        break;
    case 'minor':
        minor++;
        patch = 0;
        break;
    case 'patch':
        patch++;
        break;
}

const newVersion = `${major}.${minor}.${patch}`;

console.log(`Bumping version from ${currentVersion} to ${newVersion} (${incrementType})`);

// Update package.json
packageJson.version = newVersion;
fs.writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2) + '\n');

// Now run the update script to sync all other files
const { execSync } = require('child_process');
execSync('node scripts/update-version.js', { stdio: 'inherit' });

console.log(`✅ Version bumped from ${currentVersion} to ${newVersion}`);

// Output the new version on a separate line for easy capture
console.log(newVersion);
