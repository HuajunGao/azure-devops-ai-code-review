import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import './mock-task-lib';
import { Repository } from '../repository';

describe('Repository review context', () => {
    const createdDirs: string[] = [];

    afterEach(() => {
        delete process.env['TEST_SOURCE_REPO_PATH'];
        for (const dir of createdDirs.splice(0)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    function createRepoFixture(): string {
        const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-review-context-'));
        createdDirs.push(repoPath);

        fs.mkdirSync(path.join(repoPath, 'src', 'Feature'), { recursive: true });
        fs.writeFileSync(path.join(repoPath, 'AGENTS.md'), '# Root Rules\nOnly flag real bugs.');
        fs.writeFileSync(path.join(repoPath, 'src', 'AGENTS.md'), '# Source Rules\nRespect service boundaries.');
        fs.writeFileSync(path.join(repoPath, 'package.json'), JSON.stringify({ name: 'fixture' }, null, 2));
        fs.writeFileSync(path.join(repoPath, 'Fixture.sln'), 'Microsoft Visual Studio Solution File');
        fs.writeFileSync(path.join(repoPath, 'src', 'Feature', 'Feature.csproj'), '<Project Sdk="Microsoft.NET.Sdk" />');
        fs.writeFileSync(path.join(repoPath, 'src', 'Feature', 'Example.cs'), [
            'namespace Fixture;',
            'public class Example',
            '{',
            '    public string Name { get; set; } = string.Empty;',
            '}'
        ].join('\n'));

        return repoPath;
    }

    it('loads root and parent instruction files plus lightweight repo metadata', () => {
        process.env['TEST_SOURCE_REPO_PATH'] = createRepoFixture();

        const repository = new Repository();
        const context = repository.GetRepositoryReviewContext(
            'src/Feature/Example.cs',
            ['AGENTS.md'],
            true,
            12000
        );

        expect(context).toContain('Repository instructions: AGENTS.md');
        expect(context).toContain('Only flag real bugs.');
        expect(context).toContain('Repository instructions: src/AGENTS.md');
        expect(context).toContain('Respect service boundaries.');
        expect(context).toContain('Repository metadata: package.json');
        expect(context).toContain('Repository metadata: Fixture.sln');
        expect(context).toContain('Repository metadata: src/Feature/Feature.csproj');
    });

    it('loads numbered current file context around changed lines', () => {
        process.env['TEST_SOURCE_REPO_PATH'] = createRepoFixture();

        const repository = new Repository();
        const context = repository.GetCurrentFileContext('src/Feature/Example.cs', [4], 1, 4000);

        expect(context).toContain('1: namespace Fixture;');
        expect(context).toContain('4:     public string Name { get; set; } = string.Empty;');
    });
});
