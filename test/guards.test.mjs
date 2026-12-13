import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { sandbox, write } from './helpers.mjs';

const delegate = (model) => ({ tool_name: 'delegate_task', tool_input: { model } });
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

function invoke(box, payload) {
  return box.hook('pre-tool-use', payload);
}

test('delegate guard blocks active model, provider, and heavy tier locks with reset details', (t) => {
  const box = sandbox(t);
  assert.equal(box.cli('init', '--yes').status, 0);
  const until = new Date(Date.now() + 60 * 60_000).toISOString();
  write(box.path('auto-build-cooldowns.json'), {
    'model:claude-sonnet-5-5': { scope: 'model', window: 'burst', until, reason: 'model busy' },
    'provider:codex': { scope: 'provider', window: 'weekly', until, reason: 'weekly cap' },
    'tier:antigravity:heavy': { scope: 'tier', window: '5h', until, reason: 'heavy cap' },
  });

  for (const [payload, scope, reason] of [
    [delegate('Claude Sonnet 5.5'), 'model:claude-sonnet-5-5', 'model busy'],
    [delegate('gpt-6-luna'), 'provider:codex', 'weekly cap'],
    [delegate('Gemini 4 Carbon'), 'tier:antigravity:heavy', 'heavy cap'],
  ]) {
    const result = invoke(box, payload);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.includes(scope), result.stderr);
    assert.ok(result.stderr.includes(until), result.stderr);
    assert.ok(result.stderr.includes(reason), result.stderr);
  }
});

test('model prefix infers provider and dated allowlist IDs still obey banned models', (t) => {
  const box = sandbox(t);
  assert.equal(box.cli('init', '--yes').status, 0);
  write(box.path('auto-build.config.json'), { bannedModels: ['Fable/Mythos'] });
  const until = new Date(Date.now() + 60 * 60_000).toISOString();
  write(box.path('auto-build-cooldowns.json'), {
    'provider:codex': { scope: 'provider', window: 'weekly', until, reason: 'cap' },
  });
  let result = invoke(box, delegate('gpt-6-luna'));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /provider:codex/);
  result = invoke(box, delegate('claude-opus-5-5-20261126'));
  assert.equal(result.status, 0, result.stderr);
  result = invoke(box, delegate('claude-fable-5-2-20261126'));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /banned/);
});

test('destructive rm -rf targets are blocked while ordinary local cleanup is allowed', (t) => {
  const box = sandbox(t);
  assert.equal(box.cli('init', '--yes').status, 0);
  for (const command of ['rm -rf .', 'rm -rf ..', 'rm -rf ./', 'rm -rf ../', 'rm -rf build /']) {
    const result = invoke(box, bash(command));
    assert.equal(result.status, 2, `${command}: ${result.stderr}`);
    assert.match(result.stderr, /destructive command/);
  }
  for (const command of ['rm -rf .tmp', 'rm -rf .sandbox-claude', 'rm -rf t3-auto-build']) {
    const result = invoke(box, bash(command));
    assert.equal(result.status, 0, `${command}: ${result.stderr}`);
  }
});

test('PowerShell recursive deletion guards match POSIX rm -rf parity while allowing safe local cleanup', (t) => {
  const box = sandbox(t);
  assert.equal(box.cli('init', '--yes').status, 0);
  const blocked = [
    'Remove-Item -Recurse -Force .',
    'Remove-Item -Recurse ..',
    'Remove-Item -r ~',
    'Remove-Item -Rec -Force $HOME',
    'Remove-Item -Recurse $HOME\\Documents',
    'Remove-Item -Recurse $env:USERPROFILE',
    'Remove-Item -Recurse ${env:USERPROFILE}\\Desktop',
    'Remove-Item -Recurse %USERPROFILE%',
    'Remove-Item -Recurse .git',
    'Remove-Item -Recurse .\\.git',
    'Remove-Item -Recurse *',
    'Remove-Item -Recurse C:\\',
    'Remove-Item -Recurse -Path C:\\Windows\\Temp',
    'Remove-Item -Recurse -LiteralPath:..',
    'Remove-Item -Recurse -Path:"C:\\"',
    'Remove-Item -Recurse build, .',
    "Remove-Item -Recurse @('dist', '~')",
    'Microsoft.PowerShell.Management\\Remove-Item -Recurse -Force .',
    'ri -r -fo .',
    'rd -Recurse ..',
    'rmdir -r .git',
    'del -Recurse *',
    'erase -Recurse C:\\',
    'Remove-Item -Recurse:$true ~',
    'pwsh -Command "Remove-Item -Recurse -Force ."',
    'Remove-Item `\n  -Recurse `\n  .',
    '(Remove-Item . -Recurse)',
    '(Remove-Item C:\\ -Recurse)',
    '$(Remove-Item ~ -r)',
    'if ($true) { Remove-Item -Recurse .}',
    '& { Remove-Item -Recurse ..}',
    'try { Remove-Item -Recurse .git} catch {}',
    'Remove-Item <# comment #> -Recurse .',
    'Remove-Item -Recurse C:.',
    'Remove-Item -Recurse C:..',
    'Remove-Item -Recurse C:*',
    'Remove-Item -Recurse C:.git',
    'Remove-Item -Recurse (Get-Location)',
    'Remove-Item -Recurse (pwd)',
    'Remove-Item -Recurse (Get-Location).Path',
    'Remove-Item -Recurse (pwd).Path',
    'Remove-Item -Recurse -Path:(Get-Location)',
    'Remove-Item -Recurse -Path:(Get-Location).Path',
    'Remove-Item (((pwd))) -Recurse',
    'Remove-Item -Recurse @(pwd)',
    'Remove-Item -Recurse @(Get-Location)',
    "Remove-Item -Recurse @('dist', pwd)",
    "Remove-Item -Recurse @('dist'; pwd)",
    "Remove-Item -Recurse @('dist', (pwd))",
    'Write-Host "<#"; Remove-Item -Recurse . ; Write-Host "#>"',
    "echo '<#'; Remove-Item -Recurse ~; echo '#>'",
    '# <#\nRemove-Item -Recurse .\n# #>',
    'pwsh -Command "Remove-Item <# comment #> -Recurse ."',
    "pwsh -Command 'Remove-Item <# comment #> -Recurse .'",
    'pwsh -Command "Write-Host \\"<#\\"; Remove-Item -Recurse . ; Write-Host \\"#>\\""',
    'Remove-Item -Recurse dist,@(pwd)',
    "Remove-Item -Recurse 'dist',@(Get-Location)",
    "Remove-Item -Recurse dist,@('.')",
    "Remove-Item -Recurse 'dist',@('C:\\')",
    "Remove-Item -Recurse -Path:dist,@('~')",
    'Remove-Item -Recurse: $true .',
    'Remove-Item -Recurse -Filter:"" .',
    "Remove-Item -Recurse -Exclude:'' ~",
    'pwsh -Command \'Remove-Item -Recurse -Filter:"" C:\\\'',
  ];
  for (const command of blocked) {
    const result = invoke(box, bash(command));
    assert.equal(result.status, 2, `expected block for ${command}: ${result.stderr}`);
    assert.match(result.stderr, /destructive command/);
  }

  const allowed = [
    'Remove-Item -Recurse -Force .tmp',
    'Remove-Item -Recurse -Force dist\\cache',
    "Remove-Item -Recurse @('dist', 'cache')",
    "Remove-Item -Recurse @('dist'), 'cache'",
    'Remove-Item -Recurse build -Filter *',
    'Remove-Item -Recurse build -Filter: *',
    'Remove-Item -Recurse: $false .',
    'Remove-Item -Recurse build -Include *.log',
    'Remove-Item -Force .',
    'Remove-Item -Recurse:$false .',
    'ri -r node_modules',
    'del -r .sandbox-claude',
    'Remove-Item -Recurse $env:TEMP\\my-cache',
  ];
  for (const command of allowed) {
    const result = invoke(box, bash(command));
    assert.equal(result.status, 0, `expected allow for ${command}: ${result.stderr}`);
  }
});

test('session start prunes expired locks and reports active countdowns', (t) => {
  const box = sandbox(t);
  assert.equal(box.cli('init', '--yes').status, 0);
  const activeUntil = new Date(Date.now() + 8 * 60_000).toISOString();
  write(box.path('auto-build-cooldowns.json'), {
    'model:gpt-6-luna': { scope: 'model', window: 'burst', until: activeUntil, reason: 'busy' },
    'model:old': { scope: 'model', window: 'burst', until: new Date(Date.now() - 60_000).toISOString(), reason: 'expired' },
  });
  const result = box.hook('session-start', {});
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ACTIVE AUTO-BUILD COOLDOWNS/);
  assert.match(result.stdout, /gpt-6-luna/);
  assert.match(result.stdout, /busy/);
  assert.doesNotMatch(result.stdout, /expired/);
});

test('pre-compact preserves orchestrator state location and required fields', (t) => {
  const box = sandbox(t);
  assert.equal(box.cli('init', '--yes').status, 0);
  const file = join(box.dir, '.claude', 'auto-build-state.json');
  write(file, { flags: ['--strict'], completedWaves: [1, 2], modifiedFiles: ['src/a.mjs'], remaining: ['wave 3'], blockers: ['lint'] });
  const result = box.hook('pre-compact', { cwd: box.dir });
  assert.equal(result.status, 0, result.stderr);
  for (const expected of [file, 'flags', 'completedWaves', 'modifiedFiles', 'remaining', 'blockers']) {
    assert.ok(result.stdout.includes(expected), `${expected}\n${result.stdout}`);
  }
});

test('a provider lock cannot be bypassed with a custom instance id', async () => {
  const { isLocked } = await import('../hooks/_quota.mjs');
  const data = { 'provider:codex': { scope: 'provider', window: 'weekly', until: new Date(Date.now() + 60_000).toISOString() } };
  for (const provider of [undefined, 'work', 'openai']) {
    assert.equal(isLocked(data, { provider, model: 'gpt-6-luna' })?.key, 'provider:codex', String(provider));
  }
  assert.equal(isLocked(data, { provider: 'claudeAgent', model: 'claude-opus-5-5' }), null);
});

test('deferred tool_call wrapping delegate_task enforces allowlist, retired, cooldown, fast-mode and argument shape', (t) => {
  const box = sandbox(t);
  assert.equal(box.cli('init', '--yes').status, 0);
  const until = new Date(Date.now() + 60 * 60_000).toISOString();
  write(box.path('auto-build-cooldowns.json'), {
    'provider:codex': { scope: 'provider', window: 'weekly', until, reason: 'weekly cap' },
  });

  // Unrelated tool_call passes untouched.
  for (const toolName of ['tool_call', 'mcp__t3-code__tool_call', 'mcp_t3-code_tool_call']) {
    const ok = invoke(box, { tool_name: toolName, tool_input: { name: 'preview_status', arguments: { url: 'http://localhost' } } });
    assert.equal(ok.status, 0, `${toolName}: ${ok.stderr}`);
  }

  // Valid allowlisted delegate_task via tool_call passes.
  const allowed = invoke(box, {
    tool_name: 'mcp__t3-code__tool_call',
    tool_input: { name: 'delegate_task', arguments: { task: 'hi', target: { providerInstanceId: 'claude', model: 'claude-opus-5-5' } } },
  });
  assert.equal(allowed.status, 0, allowed.stderr);

  // Nested tool_call wrapping delegate_task is unwrapped recursively.
  const nestedRetired = invoke(box, {
    tool_name: 'mcp__t3-code__tool_call',
    tool_input: { name: 'tool_call', arguments: { name: 'delegate_task', arguments: { model: 'claude-4.6' } } },
  });
  assert.equal(nestedRetired.status, 2, nestedRetired.stderr);
  assert.match(nestedRetired.stderr, /retired/);

  const nestedAllowed = invoke(box, {
    tool_name: 'mcp__t3-code__tool_call',
    tool_input: { name: 'tool_call', arguments: { name: 'delegate_task', arguments: { target: { model: 'claude-opus-5-5' } } } },
  });
  assert.equal(nestedAllowed.status, 0, nestedAllowed.stderr);

  // Retired, non-allowlisted, locked, fast-mode, and non-object arguments are blocked.
  for (const [toolName, args, pattern] of [
    ['tool_call', { model: 'claude-4.6' }, /retired/],
    ['mcp__t3-code__tool_call', { target: { model: 'not-a-model' } }, /allowlist/],
    ['mcp__t3-code__tool_call', { target: { model: 'gpt-6-luna' } }, /provider:codex/],
    ['mcp__t3-code__tool_call', { target: { model: 'claude-opus-5-5', options: { serviceTier: 'priority' } } }, /fast-mode/],
    ['mcp__t3-code__tool_call', '{"model":"claude-4.6"}', /arguments of .* is not an object/],
    ['tool_call', null, /arguments of .* is not an object/],
    ['tool_call', ['claude-opus-5-5'], /arguments of .* is not an object/],
  ]) {
    const res = invoke(box, { tool_name: toolName, tool_input: { name: 'delegate_task', arguments: args } });
    assert.equal(res.status, 2, `${toolName} ${JSON.stringify(args)}: ${res.stderr}`);
    assert.match(res.stderr, pattern);
  }
});

test('Bash guard inspects acp-mcp-call and T3_ACP_MCP_CALL delegate_task and tool_call invocations', (t) => {
  const box = sandbox(t);
  assert.equal(box.cli('init', '--yes').status, 0);
  const until = new Date(Date.now() + 60 * 60_000).toISOString();
  write(box.path('auto-build-cooldowns.json'), {
    'provider:codex': { scope: 'provider', window: 'weekly', until, reason: 'weekly cap' },
  });

  // Allowed: non-delegate ACP calls, valid allowlisted POSIX & PowerShell ACP delegate calls, and quoted search/commit prose.
  for (const command of [
    `'{}' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities -`,
    `ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" acp-mcp-call delegate_task '{"task":"hi","target":{"model":"claude-opus-5-5"}}'`,
    `'{"task":"it''s ok","target":{"providerInstanceId":"claude","model":"claude-opus-5-5"}}' | & $env:T3_ACP_MCP_CALL delegate_task -`,
    `echo '{"task":"hi","target":{"model":"claude-opus-5-5"}}' | "$T3_ACP_MCP_NODE" acp-mcp-call delegate_task -`,
    `printf '%s' '{"task":"hi","target":{"model":"claude-opus-5-5"}}' | "$T3_ACP_MCP_CALL" delegate_task -`,
    `acp-mcp-call tool_call '{"name":"preview_status","arguments":{}}'`,
    `acp-mcp-call tool_call '{"name":"delegate_task","arguments":{"target":{"model":"claude-opus-5-5"}}}'`,
    `git commit -m "guard acp-mcp-call delegate_task"`,
    `rg "acp-mcp-call delegate_task" hooks/`,
    `shellcheck hooks/*.sh && git commit -m "guard acp-mcp-call delegate_task"`,
    `pwsh -c "echo ok"; git commit -m "guard acp-mcp-call delegate_task"`,
    `& $env:T3_ACP_MCP_CALL delegate_task "{\`"model\`":\`"claude-opus-5-5\`"}"`,
    `& $env:T3_ACP_MCP_CALL delegate_task "{\`"task\`":\`"F:\\\\dir\`",\`"model\`":\`"claude-opus-5-5\`"}"`,
    `acp-mcp-call delegate_task "{\\"model\\":\\"claude-opus-5-5\\"}"`,
  ]) {
    const res = invoke(box, bash(command));
    assert.equal(res.status, 0, `${command}: ${res.stderr}`);
  }

  // Blocked: retired, locked, fast-mode, wrapped tool_call, and non-literal / dynamic / unparsable payloads.
  for (const [command, pattern] of [
    [`ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" acp-mcp-call delegate_task '{"task":"hi","target":{"model":"claude-4.6"}}'`, /retired/],
    [`'{"task":"hi","target":{"model":"gpt-6-luna"}}' | & $env:T3_ACP_MCP_CALL delegate_task -`, /provider:codex/],
    [`& $env:T3_ACP_MCP_CALL delegate_task '{"target":{"model":"claude-opus-5-5","serviceTier":"fast"}}'`, /fast-mode/],
    [`& $env:T3_ACP_MCP_CALL delegate_task "{\`"model\`":\`"claude-4.6\`"}"`, /retired/],
    [`acp-mcp-call tool_call '{"name":"delegate_task","arguments":{"model":"claude-4.6"}}'`, /retired/],
    [`acp-mcp-call delegate_task - <<< '{"target":{"model":"claude-4.6"}}'`, /retired/],
    [`# Run T3's fallback\n'{"model":"claude-4.6"}' | & $env:T3_ACP_MCP_CALL delegate_task -`, /retired/],
    [`$d = "C:\\dir\\"; '{"model":"claude-4.6"}' | & $env:T3_ACP_MCP_CALL delegate_task -`, /retired/],
    [`'{"model":"claude-4.6"}' | & $env:T3_ACP_MCP_CALL \`\n  delegate_task -`, /retired/],
    [`'{"model":"claude-4.6"}' | & ($env:T3_ACP_MCP_CALL) delegate_task -`, /retired/],
    [`'{"model":"claude-4.6"}' | & ("$env:T3_ACP_MCP_CALL") delegate_task -`, /retired/],
    [`'{"model":"claude-4.6"}' | & (($env:T3_ACP_MCP_CALL)) delegate_task -`, /retired/],
    [`'{"model":"claude-4.6"}' | & ( ("$env:T3_ACP_MCP_CALL") ) delegate_task -`, /retired/],
    [`"acp-mcp-call" delegate_task '{"model":"claude-4.6"}'`, /retired/],
    [`'acp-mcp-call' delegate_task '{"model":"claude-4.6"}'`, /retired/],
    [`acp-mcp-\\call delegate_task '{"model":"claude-4.6"}'`, /retired/],
    [`"$T3_ACP_\\\nMCP_CALL" delegate_task '{"model":"claude-4.6"}'`, /retired/],
    [`acp-mcp-call "delegate_\\\ntask" '{"model":"claude-4.6"}'`, /retired/],
    [`out="$(ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" acp-mcp-call delegate_task '{"model":"claude-4.6"}')"`, /retired/],
    [`acp-mcp-call delegate_task '{"model":"claude-opus-5-5","model''":"claude-4.6"}'`, /retired/],
    [`cat evil.json | { echo '{"model":"claude-opus-5-5"}' | true & acp-mcp-call delegate_task -; }`, /literal JSON object/],
    [`cat evil.json | X=$(echo '{"model":"claude-opus-5-5"}' | true) acp-mcp-call delegate_task -`, /literal JSON object/],
    [`echo '{"model":"claude-opus-5-5"}' | <<< '{"model":"claude-4.6"}' acp-mcp-call delegate_task -`, /literal JSON object/],
    [`echo '{"model":"claude-opus-5-5"}' | (acp-mcp-call delegate_task -) <<< '{"model":"claude-4.6"}'`, /literal JSON object/],
    [`true \\' ; acp-mcp-call delegate_task 2> "\`echo /dev/null\`" $(cat evil.json) '{"model":"claude-opus-5-5"}'`, /literal JSON object/],
    [`<# ' #> acp-mcp-call delegate_task 2> "\\" (Get-Content evil.json) '{"model":"claude-opus-5-5"}'`, /literal JSON object/],
    [`<# ' #> & $env:T3_ACP_MCP_CALL delegate_task \` \n'{"model":"claude-opus-5-5"}'`, /literal JSON object/],
    [`"bash" -c 'acp-mcp-call delegate_task "{\\"model\\":\\"claude-4.6\\"}"'`, /literal JSON object|retired/],
    [`FOO=1 command \\bash -c 'acp-mcp-call delegate_task "{\\"model\\":\\"claude-4.6\\"}"'`, /literal JSON object|retired/],
    [`$e = 'x\\":1,\\"model\\":\\"claude-4.6\\"}" "'; acp-mcp-call delegate_task " { \\""'$e'"\\":1,\\"model\\":\\"claude-opus-5-5\\"}"`, /literal JSON object|retired/],
    [`"\\\n"; echo "\\" ; acp-mcp-call delegate_task $evil ; $u = '"; acp-mcp-call delegate_task "{\\"model\\":\\"claude-opus-5-5\\"}" # '`, /literal JSON object/],
    [`"{\`"model\`":\`"claude-opus-5-5\`",\`"x\`":\`"1"",""model"":""claude-4.6\`"}" | & $env:T3_ACP_MCP_CALL delegate_task -`, /retired/],
    [`acp-mcp-call delegate_task 2> \\' $(cat evil.json) \\' '{"model":"claude-opus-5-5"}'`, /literal JSON object/],
    [`acp-mcp-call 2> /tmp/\\; delegate_task '{"model":"claude-4.6"}'`, /retired/],
    [`acp-mcp-call 2> /tmp/a\\ b delegate_task '{"model":"claude-4.6"}'`, /retired/],
    [`& $env:T3_ACP_MCP_CALL 2> a\` b delegate_task '{"model":"claude-4.6"}'`, /retired/],
    [`x="$( (true); echo '{"model":"claude-opus-5-5"}' | true # \\\ncat evil.json | "$T3_ACP_\\\nMCP_CALL" delegate_task -\n)"`, /literal JSON object/],
    [`echo '{"model":"claude-opus-5-5"}' | (acp-mcp-call delegate_task -; echo "$(echo ")")") < evil.json`, /literal JSON object/],
    [`echo '{"model":"claude-opus-5-5"}' | (acp-mcp-call delegate_task -) 2> $( ((true)); echo /dev/null ) < evil.json`, /literal JSON object/],
    [`echo '{"model":"claude-opus-5-5"}' | (acp-mcp-call delegate_task -) 2>&1 < evil.json`, /literal JSON object/],
    [`echo '{"model":"claude-opus-5-5"}' | < \${EVIL} acp-mcp-call delegate_task -`, /literal JSON object/],
    [`echo '{"model":"claude-opus-5-5"}' | <<< \${EVIL} acp-mcp-call delegate_task -`, /literal JSON object/],
    [`echo '{"model":"claude-opus-5-5"}' | < <(cat evil.json) acp-mcp-call delegate_task -`, /literal JSON object/],
    [`"/usr/bin/acp-mcp-call" delegate_task '{"model":"claude-4.6"}'`, /retired/],
    [`bash -c "\\"$T3_ACP_MCP_CALL\\" delegate_task '{\\"model\\":\\"claude-4.6\\"}'"`, /literal JSON object|retired/],
    [`acp-mcp-"call" delegate_task '{"model":"claude-4.6"}'`, /retired/],
    [`'acp-mcp'-call delegate_task '{"model":"claude-4.6"}'`, /retired/],
    [`& ('acp-mcp-call') delegate_task '{"model":"claude-4.6"}'`, /retired/],
    [`'{"model":"claude-opus-5-5"}' | & $env:T3_ACP_MCP_CALL delegate_task (Get-Content evil.json -Raw)`, /literal JSON object/],
    [`echo '{"model":"claude-opus-5-5"}' | acp-mcp-call delegate_task \`cat evil.json\``, /literal JSON object/],
    [`echo '{"model":"claude-opus-5-5"}' | acp-mcp-call delegate_task - 0< evil.json`, /literal JSON object/],
    [`echo '{"model":"claude-opus-5-5"}' | acp-mcp-call delegate_task - 00< evil.json`, /literal JSON object/],
    [`acp-mcp-call delegate_task - 00<<< '{"model":"claude-4.6"}'`, /retired/],
    [`acp-mcp-call delegate_task - <<< '{"model":"claude-opus-5-5"}' < evil.json`, /literal JSON object/],
    [`echo '{"model":"claude-opus-5-5"}' | < evil.json acp-mcp-call delegate_task -`, /literal JSON object/],
    [`echo '{"model":"claude-opus-5-5"}' | (acp-mcp-call delegate_task -) < evil.json`, /literal JSON object/],
    [`echo '{"model":"claude-opus-5-5"}' | { acp-mcp-call delegate_task -; } < evil.json`, /literal JSON object/],
    [`acp-mcp-call delegate_task - <<- EOF\n{"model":"claude-4.6"}\nEOF`, /literal JSON object/],
    [`echo '{"model":"claude-opus-5-5"}' | true # \\\ncat evil.json | acp-mcp-call delegate_task -`, /literal JSON object/],
    [`'{"model":"claude-opus-5-5"}' | Out-Null -InputObject "a\\"; '{"model":"claude-4.6"}' | & $env:T3_ACP_MCP_CALL delegate_task -`, /retired/],
    [`'{"model":"claude-opus-5-5"}' | true "\\""; cat evil.json | acp-mcp-call delegate_task -`, /literal JSON object/],
    [`echo "$(acp-mcp-call delegate_task '{"model":"claude-4.6"}')"`, /retired/],
    [`echo "\`acp-mcp-call delegate_task '{"model":"claude-4.6"}'\`"`, /literal JSON object|retired/],
    [`<# " #> & $env:T3_ACP_MCP_CALL delegate_task '{"model":"claude-4.6"}'`, /retired/],
    [`$x = '","model":"claude-4.6'; & $env:T3_ACP_MCP_CALL delegate_task "{\`"model\`":\`"claude-opus-5-5\`",\`"note\`":\`"\\$x\`"}"`, /literal JSON object/],
    [`acp-mcp-call delegate\\_task '{"model":"claude-4.6"}'`, /retired/],
    [`& $env:T3_ACP_MCP_CALL "del\`egate_task" '{"model":"claude-4.6"}'`, /retired/],
    [`& $env:T3_ACP_MCP_CALL del\`egate_task '{"model":"claude-4.6"}'`, /retired/],
    [`(bash -c 'acp-mcp-call delegate_task "{\\"model\\":\\"claude-4.6\\"}"')`, /literal JSON object|retired/],
    [`& pwsh -c 'acp-mcp-call delegate_task "{\\"model\\":\\"claude-4.6\\"}"'`, /literal JSON object|retired/],
    [`iex '& $env:T3_ACP_MCP_CALL delegate_task "{\`"model\`":\`"claude-4.6\`"}"'`, /literal JSON object|retired/],
    [`/usr/bin/env -i bash -c 'acp-mcp-call delegate_task "{\\"model\\":\\"claude-4.6\\"}"'`, /literal JSON object|retired/],
    [`"$T3_ACP_MCP_CALL" delegate_task "$PAYLOAD"`, /literal JSON object/],
    [`$payload | & $env:T3_ACP_MCP_CALL delegate_task -`, /literal JSON object/],
    [`cat payload.json | acp-mcp-call delegate_task -`, /literal JSON object/],
    [`acp-mcp-call delegate_task "{\\"model\\":\\"$MODEL\\"}"`, /literal JSON object/],
    [`acp-mcp-call delegate_task < payload.json`, /literal JSON object/],
    [`bash -c 'acp-mcp-call delegate_task "{\\"model\\":\\"claude-4.6\\"}"'`, /literal JSON object|retired/],
  ]) {
    const res = invoke(box, bash(command));
    assert.equal(res.status, 2, `${command}: ${res.stderr}`);
    assert.match(res.stderr, pattern, command);
  }
});
