# Automatic Versioning System

This project uses an automatic versioning system to keep all version numbers in sync across multiple files.

## Files that contain version numbers:
- `package.json` - Main version source
- `vss-extension.json` - Azure DevOps extension manifest
- `ai-code-review/task.json` - Task definition with Major/Minor/Patch structure
- `ai-code-review/main.ts` - Hardcoded version string
- `ai-code-review/package.json` - Task package.json

## Scripts

### Manual Version Management
Use these commands when you want to manually control versioning:

```bash
# Increment patch version (1.0.36 -> 1.0.37)
npm run bump:patch

# Increment minor version (1.0.36 -> 1.1.0)
npm run bump:minor

# Increment major version (1.0.36 -> 2.0.0)
npm run bump:major

# Just sync all files to current package.json version (no increment)
npm run update-version
```

### Automatic Version Management (using npm version)
These use npm's built-in versioning and also update all files:

```bash
# Increment patch version using npm version
npm run version:patch

# Increment minor version using npm version  
npm run version:minor

# Increment major version using npm version
npm run version:major
```

## Azure Pipeline Integration

The Azure Pipeline automatically increments the patch version on every build by running:
```bash
npm run version:patch
```

The pipeline also commits the version changes back to the repository with the commit message "Auto-increment version [skip ci]" to prevent triggering another build.

## Manual Usage Examples

```bash
# Before a bug fix release
npm run bump:patch

# Before adding new features  
npm run bump:minor

# Before breaking changes
npm run bump:major

# After manually editing package.json version
npm run update-version
```

## How It Works

1. **Source of Truth**: The `package.json` file in the root directory is the single source of truth for the version number.

2. **Update Script**: `scripts/update-version.js` reads the version from `package.json` and updates all other files:
   - Updates `vss-extension.json` version field
   - Updates `ai-code-review/task.json` with Major/Minor/Patch object
   - Updates the hardcoded version string in `ai-code-review/main.ts`
   - Updates `ai-code-review/package.json` if it exists

3. **Bump Script**: `scripts/bump-version.js` increments the version in `package.json` and then calls the update script.

4. **Pipeline Integration**: The Azure DevOps pipeline automatically increments the patch version and commits the changes back to the repository.

## Customizing Pipeline Versioning

If you want to change the automatic versioning behavior in the pipeline:

1. **Change increment type**: Modify the pipeline to use `npm run bump:minor` or `npm run bump:major` instead of `npm run version:patch`

2. **Disable auto-versioning**: Remove or comment out the auto-increment step in `azure-pipelines.yml`

3. **Conditional versioning**: Add logic to only increment version based on commit messages or branch names

## Troubleshooting

- **Files out of sync**: Run `npm run update-version` to sync all files to the current `package.json` version
- **Pipeline fails on git push**: Ensure the pipeline has permission to push to the repository
- **Version conflicts**: Check that no manual edits were made to version numbers in individual files
