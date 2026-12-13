import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { buildPlan } from '../../src/agents/planner.js';
import { AuditLogger, type AuditEvent } from '../../src/audit/audit.js';
import { DomainAttemptRunner, type AttemptResult } from '../../src/application/execution/attempt_runner.js';
import { buildDebugBrief } from '../../src/application/execution/debug_brief.js';
import { projectExecutionPlan } from '../../src/application/execution/execution_adapter.js';
import { QualityAssessmentService } from '../../src/application/execution/quality_assessment_service.js';
import { AttemptResultProcessor } from '../../src/application/project_management/attempt_result_processor.js';
import { ProjectGraphPersistenceService } from '../../src/application/planning/project_graph_persistence_service.js';
import { ProjectController } from '../../src/application/project_management/project_controller.js';
import { ProjectManagerIntakeService } from '../../src/application/project_management/project_manager_intake.js';
import { ProjectOrchestrator, type ProjectOrchestratorOptions } from '../../src/application/project_management/orchestrator.js';
import { TicketLifecycleService } from '../../src/application/project_management/ticket_lifecycle_service.js';
import { TicketRegistrationService } from '../../src/application/project_management/ticket_registration_service.js';
import { TicketWorkflow } from '../../src/application/project_management/ticket_workflow.js';
import { parseUserChangeRequest } from '../../src/application/project_management/user_change_request.js';
import { loadConfigWithPath } from '../../src/config/config.js';
import { materializeProjectGraph } from '../../src/application/planning/project_graph_persistence_service.js';
import { createObjectId, type ObjectId } from '../../src/domain/identity/object_id.js';
import { reviseObjectEnvelope } from '../../src/domain/objects/object_envelope.js';
import { PhaseSchema } from '../../src/domain/phases/phase.js';
import { TicketSchema } from '../../src/domain/tickets/ticket.js';
import { type Phase } from '../../src/domain/planning/execution_plan.js';
import { DEFAULT_MODEL_POOLS } from '../../src/domain/workflow/role.js';
import { phaseDocForIteration, testPlanDocForIteration } from '../../src/domain/planning/document_contract.js';
import { verificationSupplementRoot } from '../../src/domain/quality/test_assets.js';
import { DomainObjectRepository } from '../../src/infrastructure/repository/domain_object_repository.js';
import { FileDebugWiki } from '../../src/infrastructure/knowledge/file_debug_wiki.js';
import { LLMRouter } from '../../src/llm/router.js';
import { PluginHost } from '../../src/plugins/host.js';
import { createRuntimeExecutionTurnRequestPort } from '../../src/runtime/execution_turn_request.js';
import { createRuntimeRecordReplay } from '../../src/runtime/record_replay.js';
import type { Sandbox } from '../../src/sandbox/types.js';
import { GitService } from '../../src/workspace/git.js';
import { ProjectContainer } from '../../src/workspace/project_container.js';
import { bugContracts } from '../helpers/ticket_fixtures.js';
import { fixtureExecutionRequest } from '../support/execution_request_fixture.js';

describe('candidate content failure through Runtime, Runner and PM', () => {
  it.each(['malformed', 'permission-denied', 'tool-not-allowed', 'stale-assessment'] as const)('retains %s on the original Ticket without creating a product Bug', async kind => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-content-routing-')));
    const envKeys = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const;
    const previous = envKeys.map(key => process.env[key]);
    const requests: unknown[] = [];
    const malformed = '{"thoughts":"malformed complete provider response","actions":[],"done":false';
    const deniedTest = JSON.stringify({ thoughts: 'Request verification through its permission boundary',
      actions: [{ tool: 'run_program', args: { args: ['-m', 'pytest', 'tests/test_functional.py'] } }], done: false });
    const unavailableTest = JSON.stringify({ thoughts: 'Request a gate that Runtime deliberately deferred',
      actions: [{ tool: 'run_tests', args: { args: ['tests/test_functional.py'] } }], done: false });
    const plan = samplePlan();
    const first = plan.steps[0]!;
    const requirement = first.outputs[0]!;
    const originalRequirement = '# Accepted requirement\nPreserve the calculation contract.\n';
    const revisedRequirement = '# Revised requirement\nPreserve the calculation contract for all inputs.\n';
    const staleAssessment = (round: number) => JSON.stringify({
      thoughts: 'Assess and write the change in the final round',
      qualityAssessment: {
        completion: 1, upstreamAlignment: 1,
        metrics: Object.fromEntries(Object.keys(first.qualityGate?.metrics ?? {}).map(name => [name, 1])),
        evidence: ['Requirement reviewed.'],
      },
      actions: round === 1 ? [{ tool: 'replace_in_file', args: {
        path: requirement, find: originalRequirement, replace: revisedRequirement, expectedCount: 1,
      } }] : [{ tool: 'read_file', args: { path: requirement, offset: round } }],
      done: true,
    });
    const retainedEvent = kind === 'permission-denied'
      ? 'domain.permission_blocked_deferred' : 'domain.agent_execution_stall_retained';
    const server = createServer((request, response) => {
      if (request.method === 'GET') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"data":[]}');
        return;
      }
      let body = '';
      request.on('data', chunk => { body += String(chunk); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; stream?: boolean };
        requests.push(input);
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(`data: ${JSON.stringify({ model: input.model,
          choices: [{ index: 0, delta: { content: kind === 'malformed' ? malformed
            : kind === 'permission-denied' ? deniedTest
              : kind === 'stale-assessment' ? staleAssessment(requests.length) : unavailableTest }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      });
    });
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      process.env.GIT_CONFIG_GLOBAL = path.join(root, 'empty-git-config');
      process.env.GIT_CONFIG_NOSYSTEM = '1';
      await fs.writeFile(process.env.GIT_CONFIG_GLOBAL, '');
      const container = new ProjectContainer(path.join(root, 'project'));
      const workspace = container.canonical().workspace;
      await workspace.ensure('.');
      // The initial design Step deliberately defers its mandatory gate and cannot expose run_tests.
      // An explicitly available program invocation exercises the same test/permission boundary.
      if (kind === 'permission-denied') first.tools = ['run_program'];
      if (kind === 'tool-not-allowed') first.tools = ['run_tests'];
      if (kind === 'stale-assessment') first.tools = ['replace_in_file', 'read_file'];
      expect(first.qualityGate).toBeDefined();
      for (const output of first.outputs) {
        await workspace.writeFile(output, output.endsWith('.py')
          ? 'def test_accepted_contract():\n    assert 1 + 1 == 2\n'
          : originalRequirement);
      }
      const graph = materializeProjectGraph({ draft: plan, topic: 'Deliver an accepted calculation.', projectName: 'content-routing' });
      const repository = new DomainObjectRepository(container.state);
      await repository.load();
      await new ProjectGraphPersistenceService(repository).persistGraph(graph);
      let changeRequestId: ObjectId | undefined;
      if (kind === 'stale-assessment') {
        const phase = graph.phases[0]!;
        const activePhase = PhaseSchema.parse({ ...phase, ...reviseObjectEnvelope(phase), state: 'in_progress' });
        await repository.update(activePhase, activePhase.state);
        const change = parseUserChangeRequest(YAML.stringify({
          id: 'all-inputs', target: 'requirement-analysis', summary: 'Cover all inputs.',
          expected: 'Preserve the calculation contract for all inputs.', evidence: ['The accepted requirement.'],
          affectedArtifacts: [requirement],
        }));
        const accepted = await new ProjectManagerIntakeService(repository).acceptUserChangeRequest({
          projectId: graph.project.id, phaseId: phase.id, change, language: plan.language,
          artifactExists: file => workspace.exists(file), correlationId: createObjectId(),
        });
        if (accepted.status !== 'accepted') throw new Error('Expected a new Change Request');
        changeRequestId = accepted.ticket.id;
      }
      const configPath = path.join(root, 'config.yaml');
      await fs.writeFile(configPath, YAML.stringify({ llm: {
        providers: { local: { type: 'openai', api_key: '', model: 'fixture-model',
          base_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
          context_window: 131072, request_timeout_ms: 1000, stream_idle_timeout_ms: 1000 } },
        pools: Object.fromEntries(DEFAULT_MODEL_POOLS.map(role => [role, ['local']])), fallbacks: [],
      }, agent: {} }));
      const { config } = await loadConfigWithPath(configPath);
      const audit = new AuditLogger({ root: container.root, stateRoot: container.state.root,
        command: 'executor-content-routing', contentMode: 'full' });
      await audit.start();
      const plugins = new PluginHost();
      plugins.setAudit(audit);
      const recordReplay = createRuntimeRecordReplay(config, container.control, { mode: 'off' });
      const router = new LLMRouter(config, audit);
      const effects = vi.fn(async (): Promise<never> => { throw new Error('Rejected model content cannot run a sandbox action'); });
      const sandbox: Sandbox = { kind: 'subprocess', build: vi.fn(async () => ({ rebuilt: false, reason: 'No dependency change.' })),
        exec: effects, runProgram: effects, runTests: effects, installDeps: effects };
      const controller = new AbortController();
      const stop = new Error('Stop after the real PM disposition.');
      const originalEvent = audit.event.bind(audit);
      vi.spyOn(audit, 'event').mockImplementation(async (eventKind, message, data, options) => {
        await originalEvent(eventKind, message, data, options);
        if (data?.messageId === retainedEvent) controller.abort(stop);
      });
      const options: ProjectOrchestratorOptions = { workspace, git: new GitService(workspace), sandbox, router, audit,
        repository, plugins, maxRoundsPerStep: 2, abortSignal: controller.signal, recordReplay,
        ...(kind === 'stale-assessment' ? { maxDebugRoundsPerStep: 1 } : {}),
        requestPermission: async permission => {
          const approved = kind !== 'permission-denied' || permission.operationType !== 'shell_command';
          return { approved, outcome: approved ? 'approved' : 'denied', reason: 'Controlled user decision.' };
        },
        executionRequests: scope => createRuntimeExecutionTurnRequestPort({ config: config.rules, container,
          recordReplay, router, audit, scope }),
        onTransition: event => { if (event.ticketType === 'bug') controller.abort(stop); },
      };
      const runner = new DomainAttemptRunner(options, plan.language);
      const attempts: AttemptResult[] = [];
      const execute = runner.run.bind(runner);
      vi.spyOn(runner, 'run').mockImplementation(async input => {
        const result = await execute(input);
        attempts.push(result);
        return result;
      });
      const engine = new ProjectOrchestrator({ ...options, attemptRunner: runner }, plan);
      const outcome = await engine.run(graph.phases[0]!.id).then(result => result, error => error);
      const failureContext = JSON.stringify(attempts.map(attempt => ({ reason: attempt.reason, code: attempt.failure?.code })));
      if (kind === 'permission-denied') expect(outcome, failureContext).toMatchObject({ executedSteps: 1, failedStepId: expect.any(String) });
      else expect(outcome, failureContext).toBe(stop);
      if (changeRequestId) expect(attempts[0]!.reason).toContain('predates it');
      const tickets = await repository.list({ objectType: 'ticket', projectId: graph.project.id });
      expect(tickets.filter(ticket => ticket.objectType === 'ticket' && ticket.type === 'bug'),
        JSON.stringify(attempts.map(attempt => ({ failure: attempt.failure, calls: attempt.executor?.toolCalls }))))
        .toHaveLength(0);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]!.failure).toMatchObject(kind === 'permission-denied'
        ? { kind: 'infrastructure', category: 'internal', code: 'permission_blocked' }
        : { kind: 'execution', category: 'internal', code: 'agent_execution_stalled' });
      if (kind === 'permission-denied') {
        expect(attempts[0]!.executor?.toolCalls).toEqual(expect.arrayContaining([
          expect.objectContaining({ tool: 'run_program', executionStatus: 'permission-blocked', ok: false }),
        ]));
        expect(attempts[0]!.testOutcomes.every(outcome => outcome.status === 'denied')).toBe(true);
      }
      if (kind === 'tool-not-allowed') {
        expect(attempts[0]!.executor?.toolCalls).toHaveLength(2);
        expect(attempts[0]!.executor?.toolCalls.every(call => call.tool === 'run_tests' &&
          call.executionStatus === 'tool-not-allowed' && !call.ok)).toBe(true);
        expect(attempts[0]!.testOutcomes.map(outcome => outcome.status)).toEqual(['skipped', 'skipped']);
      }
      if (changeRequestId) {
        const request = await repository.read(changeRequestId);
        expect(request).toMatchObject({ type: 'change-request', state: 'in_progress', attempts: 1, applications: [] });
        expect(attempts[0]!.executor?.toolCalls).toEqual(expect.arrayContaining([
          expect.objectContaining({ tool: 'replace_in_file', ok: true }),
        ]));
        expect(attempts[0]!.changedFiles).toContain(requirement);
        expect(await workspace.readFile(requirement)).toBe(originalRequirement);
      }
      if (!changeRequestId) expect(requests).toHaveLength(kind === 'malformed' ? 4 : 2);
      // Real Runner assembly must label control-plane snapshots before Executor/provider rendering.
      const prompt = (requests[0] as { messages: Array<{ role: string; content: string }> }).messages
        .filter(message => message.role === 'user').map(message => message.content).join('\n');
      expect(prompt).toContain('## inline runtime evidence');
      expect(prompt).toContain('not files in the workspace');
      expect(prompt.split('## context\n')[1]).not.toContain('.xcompiler/objects/ticket/');
      expect(effects).not.toHaveBeenCalled();
      const events = (await container.state.readFile('audit/audit.jsonl')).split('\n').filter(line => line.trim())
        .map(line => JSON.parse(line) as AuditEvent);
      const refused = events.filter(event => event.messageId === 'llm.provider_validation_failed');
      expect(refused).toHaveLength(kind === 'malformed' ? 4 : 0);
      if (kind === 'malformed') expect(refused.every(event => event.data?.output === malformed)).toBe(true);
      expect(events.some(event => event.messageId === retainedEvent)).toBe(true);
      const logs = await repository.list({ objectType: 'log', projectId: graph.project.id });
      const failure = logs.find(log => log.objectType === 'log' && log.level === 'error');
      const structured = failure?.objectType === 'log' && failure.data.structuredFailure;
      if (kind === 'malformed') expect(structured).toMatchObject({
        code: 'agent_execution_stalled', details: { cause: { failure: { code: 'all_providers_failed',
          details: { contentRejectedOnly: true } }, cause: { cause: { assessment: { completion: {
            logicalRequestId: expect.any(String), providerAttemptId: expect.any(String), provider: 'local', model: 'openai:fixture-model',
          } } } } } },
      });
      else expect(structured).toMatchObject(kind === 'permission-denied'
        ? { kind: 'infrastructure', code: 'permission_blocked' }
        : { code: 'agent_execution_stalled', details: { stallKind: 'max-rounds' } });
    } finally {
      vi.restoreAllMocks();
      server.closeAllConnections();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      envKeys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('source delivery of a correction through the real Runner', () => {
  it.each([
    ['debug', 'downstream-only'], ['debug', 'mixed'], ['debug', 'wrong-owner'], ['debug', 'attempted-replay'],
    ['change-request', 'downstream-only'], ['change-request', 'mixed'], ['change-request', 'wrong-owner'],
    ['change-request', 'legacy-blocker'],
  ] as const)(
    'keeps the S3 %s gate local while preserving downstream evidence (%s)', async (mode, ownership) => {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-source-delivery-')));
      const envKeys = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'] as const;
      const previous = envKeys.map(key => process.env[key]);
      const plan = samplePlan();
      const source = plan.steps.find(step => step.phase === 'DETAILED_DESIGN')!;
      if (ownership === 'attempted-replay') source.tools = [...source.tools, 'run_program'];
      const contractPath = source.outputs.find(file => file.endsWith('.md'))!;
      const baselinePath = source.outputs.find(file => file.endsWith('.py'))!;
      const oldContract = '# Calculation\nKeep the accepted result.\n';
      const newContract = '# Calculation\nPass the input through unchanged at the module boundary.\n';
      const planText = 'Clarify the detailed design and leave the implementation correction to CODE.';
      const downstream = {
        category: 'product-defect' as const, code: 'calculation-contract-violated',
        summary: 'The implementation adjusts a value that the contract preserves.',
        evidence: ['Original integration run: expected 1, received 0.'], target: 'code' as const,
        affectedArtifacts: [ownership === 'wrong-owner' ? contractPath : 'src/main.py'], dependencyPackages: [],
      };
      const local = {
        category: 'deliverable-defect' as const, code: 'local-source-shortfall',
        summary: 'The detailed design omits an owned constraint.',
        evidence: ['Static inspection found no invalid-input rule.'], target: 'current-step' as const,
        affectedArtifacts: [contractPath], dependencyPackages: [],
      };
      const turns = [
        { thoughts: 'Clarify the source contract.', bugResolutionPlan: planText,
          actions: [{ tool: 'replace_in_file', args: { path: contractPath, find: oldContract,
            replace: newContract, expectedCount: 1 } },
          ...(ownership === 'attempted-replay'
            ? [{ tool: 'run_program', args: { args: ['-m', 'pytest', `${baselinePath}::test_contract`] } }]
            : [])], done: false },
        { thoughts: 'Assess the source repair and retain the historical finding.', bugResolutionPlan: planText,
          ...(mode === 'change-request' ? { changeRequestDisposition: {
            outcome: 'applied', reasonCategory: 'contract-applied',
            rationale: 'Clarified the calculation boundary.', inspectedArtifacts: [contractPath], evidence: [contractPath],
          } } : {}),
          actions: [], done: true, qualityAssessment: {
            completion: 1, upstreamAlignment: 1, metrics: {}, evidence: [contractPath, baselinePath],
            tolerance: { failedTests: 0, skippedTests: 0, warnings: 0 }, gaps: [], blockedBy: [], unavailableMetrics: [],
            findings: ownership === 'mixed' ? [downstream, local] : [downstream],
          } },
      ];
      let calls = 0;
      const server = createServer((request, response) => {
        if (request.method === 'GET') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{"data":[]}');
          return;
        }
        request.resume();
        request.on('end', () => {
          const turn = turns[Math.min(calls++, turns.length - 1)]!;
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.end(`data: ${JSON.stringify({ model: 'fixture-model',
            choices: [{ index: 0, delta: { content: JSON.stringify(turn) }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
        });
      });
      try {
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        process.env.GIT_CONFIG_GLOBAL = path.join(root, 'empty-git-config');
        process.env.GIT_CONFIG_NOSYSTEM = '1';
        await fs.writeFile(process.env.GIT_CONFIG_GLOBAL, '');
        const container = new ProjectContainer(path.join(root, 'project'));
        const workspace = container.canonical().workspace;
        await workspace.writeFile(contractPath, oldContract);
        await workspace.writeFile(baselinePath, 'from src.main import calculate\n\ndef test_contract():\n    assert calculate(1) == 1\n');
        await workspace.writeFile('src/main.py', 'def calculate(value):\n    return value - 1\n');
        const graph = materializeProjectGraph({ draft: plan, topic: 'Preserve the accepted calculation.', projectName: 'source-delivery' });
        const repository = new DomainObjectRepository(container.state);
        await repository.load();
        await new ProjectGraphPersistenceService(repository).persistGraph(graph);
        const phase = graph.phases[0]!;
        const sourceStep = graph.steps.find(step => step.type === 'DETAILED_DESIGN')!;
        const verifier = graph.steps.find(step => step.type === 'INTEGRATION_TEST')!;
        const registration = new TicketRegistrationService(repository);
        const reporterId = await registration.discovererActorIdForStep(verifier.id);
        const workflow = new TicketWorkflow(repository);
        const ticket = mode === 'change-request' ? await workflow.openChangeRequest({
          changeKind: 'contract-change', creatorActorId: reporterId,
          sourceTicketIds: [(await workflow.storyForStep(verifier.id)).id],
          triggerStepId: verifier.id, sourceStepId: verifier.id, targetStepId: sourceStep.id, propagationStepIds: [sourceStep.id],
          contractDelta: { summary: planText, before: [oldContract], after: [newContract], affectedArtifacts: [contractPath] },
          implementationPlan: [planText], verificationGate: sourceStep.acceptance,
        }) : await workflow.openBug({
          creatorActorId: reporterId, failedStep: verifier, targetStep: sourceStep, verificationStep: verifier,
          kind: 'test-failure', severity: 'high', summary: 'Calculation produced a different result.',
          message: 'Original integration run: expected 1, received 0.', category: 'test', code: 'test_command_failed',
          retryable: true, switchProvider: false, correlationId: createObjectId(),
          ...bugContracts(verifier, sourceStep, verifier, { category: 'test', code: 'test_command_failed',
            testSelectors: [baselinePath + '::test_contract'] }),
        });
        let assignment = await registration.routeAndAssign(ticket.id);
        const controller = new ProjectController(repository);
        let work = await controller.start({ phase, step: sourceStep, ticket: assignment.ticket });
        const codeStep = graph.steps.find(step => step.type === 'CODE')!;
        let legacyId: ObjectId | undefined;
        if (ownership === 'legacy-blocker') {
          const legacy = await controller.routeWorkCorrection({
            requestingTicketId: ticket.id, reportingStepId: sourceStep.id, targetStepId: codeStep.id,
            creatorActorId: assignment.assignment.assigneeActorId, finding: downstream,
          });
          legacyId = legacy.id;
          expect(await repository.read(ticket.id)).toMatchObject({ state: 'pending', blockedByTicketIds: [legacyId] });
          await repository.load();
          expect(await controller.releaseCyclicCorrectiveBlockers(graph.project.id)).toBe(1);
          assignment = await registration.routeAndAssign(ticket.id);
          work = await controller.start({ phase: work.phase, step: work.step, ticket: assignment.ticket });
        }
        const assignee = await registration.routingActorById(assignment.assignment.assigneeActorId);
        const projection = projectExecutionPlan(plan, work.phase, graph.steps);
        const executionStep = projection.byDomainStepId.get(sourceStep.id)!;
        for (const artifact of executionStep.outputs) {
          if (!await workspace.exists(artifact)) await workspace.writeFile(artifact, '# Integration test plan\nExercise the calculation boundary.\n');
        }
        const configPath = path.join(root, 'config.yaml');
        await fs.writeFile(configPath, YAML.stringify({ llm: {
          providers: { local: { type: 'openai', api_key: '', model: 'fixture-model',
            base_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
            context_window: 131072, request_timeout_ms: 1_000, stream_idle_timeout_ms: 1_000 } },
          pools: Object.fromEntries(DEFAULT_MODEL_POOLS.map(role => [role, ['local']])), fallbacks: [],
        }, agent: {} }));
        const { config } = await loadConfigWithPath(configPath);
        const audit = new AuditLogger({ root: container.root, stateRoot: container.state.root, command: 'source-delivery' });
        await audit.start();
        const plugins = new PluginHost();
        plugins.setAudit(audit);
        const recordReplay = createRuntimeRecordReplay(config, container.control, { mode: 'off' });
        const router = new LLMRouter(config, audit);
        const execute = vi.fn(async (): Promise<never> => { throw new Error('Source delivery cannot run the original Bug checks'); });
        const sandbox: Sandbox = { kind: 'subprocess', build: vi.fn(async () => ({ rebuilt: false, reason: 'No dependency change.' })),
          exec: execute, runProgram: execute, runTests: execute, installDeps: execute };
        const runner = new DomainAttemptRunner({ workspace, git: new GitService(workspace), sandbox, router, audit,
          repository, plugins, maxDebugRoundsPerStep: 3, recordReplay, requestPermission: async () => ({ approved: true }),
          executionRequests: scope => createRuntimeExecutionTurnRequestPort({ config: config.rules, container,
            recordReplay, router, audit, scope }),
        }, plan.language);
        await runner.initialize();
        const result = await runner.run({ plan: projection.plan, executionStep,
          domainStep: work.step, ticket: work.ticket, mode, assignee });

        expect(execute).not.toHaveBeenCalled();
        if (ownership === 'attempted-replay') {
          expect(result.executor?.toolCalls ?? [], result.reason).toContainEqual(expect.objectContaining({
            tool: 'run_program', ok: false, code: 'baseline_execution_deferred',
          }));
          expect(result.testOutcomes.map(outcome => outcome.status)).toEqual(['skipped']);
          return;
        }
        expect(calls, result.reason).toBe(2);
        expect(result.testOutcomes).toEqual([]);
        expect(result.executor?.toolCalls).toEqual([expect.objectContaining({ tool: 'replace_in_file', ok: true })]);
        if (ownership === 'downstream-only' || ownership === 'legacy-blocker') {
          expect(result, result.reason).toMatchObject({ ok: true, assessment: { scope: 'source-delivery', passed: true },
            ...(mode === 'debug' ? { gateFindings: [downstream] } : { deferredSourceFindings: [downstream] }) });
          expect(await workspace.readFile(contractPath)).toBe(newContract);
        } else {
          expect(result, result.reason).toMatchObject({ ok: false, failure: { code: 'quality_gate_failed' },
            assessment: { scope: 'source-delivery', passed: false,
              findings: expect.arrayContaining([ownership === 'mixed' ? local : downstream]) } });
        }
        if (mode === 'change-request' && ownership !== 'wrong-owner') {
          const processor = new AttemptResultProcessor({
            repository, controller, tickets: registration, audit, onTransition: async () => {},
          });
          await processor.process({ phase, work, steps: graph.steps, result });
          const requests = (await workflow.list()).filter(candidate => candidate.type === 'change-request' &&
            candidate.sourceTicketIds.includes(ticket.id));
          expect(requests).toEqual([expect.objectContaining({
            type: 'change-request', changeKind: 'work-correction', independentSourceDelivery: true,
            targetStepId: codeStep.id,
            contractDelta: expect.objectContaining({ affectedArtifacts: downstream.affectedArtifacts, before: downstream.evidence }),
            ...(legacyId ? { id: legacyId } : {}),
          })]);
          expect(await repository.read(ticket.id)).toMatchObject({
            blockedByTicketIds: [], state: ownership === 'mixed' ? 'in_progress' : 'closed',
          });
          if (ownership === 'mixed') expect(result.assessment?.findings).toEqual([local]);
        }
      } finally {
        server.closeAllConnections();
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
        envKeys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe('reporter verification with a matching Debug Wiki entry', () => {
  it.each(['passing', 'failed-test', 'framework-error'] as const)('keeps %s in the appropriate verification path', async scenario => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-reporter-wiki-')));
    try {
      const plan = samplePlan();
      const verification = plan.steps.find(step => step.phase === 'INTEGRATION_TEST')!;
      verification.tools = ['read_file', 'run_tests'];
      const baseline = verification.inputs[0]!;
      const selector = `${baseline}::test_calculation`;
      const summary = 'The exported calculation is wrong';
      const message = `FAILED ${selector}\nAssertionError: expected 1, received 0`;
      const container = new ProjectContainer(path.join(root, 'project'));
      const { workspace } = container.canonical();
      await workspace.writeFile('src/main.py', 'def calculate(value):\n    return value\n');
      await workspace.writeFile(baseline, 'from src.main import calculate\n\ndef test_calculation():\n    assert calculate(1) == 1\n');
      await workspace.writeFile(testPlanDocForIteration('INTEGRATION_TEST', 'P1')!, '# Integration test plan\nExercise the calculation boundary.\n');
      await workspace.writeFile(verification.outputs[0]!, '# Integration report\nRetain the verification evidence.\n');
      const git = new GitService(workspace);
      await git.raw().init();
      await git.raw().addConfig('commit.gpgsign', 'false');

      const graph = materializeProjectGraph({ draft: plan, topic: 'Deliver an accepted calculation.', projectName: 'reporter-wiki' });
      const repository = new DomainObjectRepository(container.state);
      await repository.load();
      await new ProjectGraphPersistenceService(repository).persistGraph(graph);
      const phase = graph.phases[0]!;
      const source = graph.steps.find(step => step.type === 'CODE')!;
      const verifier = graph.steps.find(step => step.type === 'INTEGRATION_TEST')!;
      const tickets = new TicketRegistrationService(repository);
      const reporterId = await tickets.discovererActorIdForStep(verifier.id);
      const workflow = new TicketWorkflow(repository);
      const controller = new ProjectController(repository);
      const bug = await workflow.openBug({
        creatorActorId: reporterId, failedStep: verifier, targetStep: source, verificationStep: verifier,
        kind: 'test-failure', severity: 'high', summary, message, category: 'test', code: 'test_command_failed',
        retryable: true, switchProvider: false, correlationId: createObjectId(),
        ...bugContracts(verifier, source, verifier, { category: 'test', code: 'test_command_failed', testSelectors: [selector] }),
      });
      const repair = await controller.start({ phase, step: source, ticket: (await tickets.routeAndAssign(bug.id)).ticket });
      const kpis = await Promise.all(repair.step.kpiIds.map(id => repository.read(id)));
      const repaired = await new QualityAssessmentService(repository).assessStep({ step: repair.step,
        metrics: kpis.flatMap(item => item.objectType === 'kpi' ? [{ metric: item.metric, value: 1 }] : []) });
      await workflow.setSolution(bug.id, { status: 'proposed', approach: 'Correct the calculation.',
        rationale: 'The existing accepted fixture reproduces the original error.', changes: ['src/main.py'],
        verification: [], updatedAt: new Date().toISOString() });
      await workflow.awaitVerification(bug.id, { stepId: repair.step.id, qualityAssessmentId: repaired.id });
      const routed = await tickets.routeAndAssign(bug.id);
      const work = await controller.start({ phase, step: verifier, ticket: routed.ticket });
      const projection = projectExecutionPlan(plan, work.phase, graph.steps);

      const wiki = new FileDebugWiki(path.join(root, 'wiki'));
      const brief = buildDebugBrief({ reason: summary, failureLog: message, phase: 'INTEGRATION_TEST',
        targetPhase: 'INTEGRATION_TEST', typedFailure: bug.failure });
      const seeded = await wiki.recordResolution({ brief, language: 'python', solution: 'Exercise the repaired calculation.' });
      expect(seeded.created).toBeDefined();
      const search = vi.spyOn(wiki, 'search');
      if (scenario === 'framework-error') search.mockRejectedValueOnce(new TypeError('fixture reporter context failed'));
      const use = vi.spyOn(wiki, 'recordUse');
      const failure = vi.spyOn(wiki, 'recordFailure');
      const configPath = path.join(root, 'config.yaml');
      await fs.writeFile(configPath, YAML.stringify({ llm: {
        providers: { local: { type: 'openai', api_key: '', model: 'fixture-model', context_window: 131072 } },
        pools: Object.fromEntries(DEFAULT_MODEL_POOLS.map(role => [role, ['local']])), fallbacks: [],
      }, agent: {} }));
      const { config } = await loadConfigWithPath(configPath);
      const audit = new AuditLogger({ root: container.root, stateRoot: container.state.root, command: 'reporter-wiki' });
      await audit.start();
      const effects = vi.fn(async (): Promise<never> => { throw new Error('Unexpected sandbox action'); });
      const runTests = vi.fn(async () => scenario === 'failed-test'
        ? { exitCode: 1, stdout: message, stderr: '', timedOut: false, durationMs: 1,
          caseResults: { passed: [], failed: [selector] } }
        : { exitCode: 0, stdout: '1 passed in 0.01s', stderr: '', timedOut: false, durationMs: 1,
          caseResults: { passed: [selector], failed: [] } });
      const sandbox: Sandbox = { kind: 'subprocess', build: async () => ({ rebuilt: false, reason: 'No dependency change.' }),
        exec: effects, runProgram: effects, runTests, installDeps: effects };
      const assessment = { completion: 1, upstreamAlignment: 1,
        metrics: { testCasePassRate: 1, interfaceCoverage: 1, integrationScenarioCoverage: 1 },
        tolerance: { failedTests: 0, skippedTests: 0, warnings: 0 }, evidence: [baseline], gaps: [], blockedBy: [], unavailableMetrics: [] };
      const responses = vi.fn(async ({ round }: { round: number }) => JSON.stringify(round === 1
        ? { thoughts: 'Execute the frozen verification.', actions: [{ tool: 'run_tests', args: {} }], done: false }
        : { thoughts: 'Evaluate the original failed case.', actions: [], done: true, qualityAssessment: assessment }));
      let rounds = 0;
      const runner = new DomainAttemptRunner({ workspace, git, sandbox, router: new LLMRouter(config, audit), audit,
        repository, plugins: new PluginHost(), debugWiki: wiki, maxRoundsPerStep: 2, requestPermission: async () => ({ approved: true }),
        executionRequests: () => fixtureExecutionRequest({ name: 'fixture-model', chat: async () => responses({ round: ++rounds }) }),
      }, plan.language);
      await runner.initialize();
      const result = await runner.run({ plan: projection.plan, executionStep: projection.byDomainStepId.get(verifier.id)!,
        domainStep: work.step, ticket: work.ticket, mode: 'verification', assignee: await tickets.routingActorById(reporterId) });
      expect(search).toHaveBeenCalled();
      expect(use).not.toHaveBeenCalled();
      expect(failure).not.toHaveBeenCalled();

      if (scenario === 'failed-test') {
        expect(result, result.reason).toMatchObject({ ok: false, failure: { kind: 'execution', category: 'test', code: 'test_command_failed' },
          wikiEntryIds: expect.arrayContaining([seeded.created]) });
        return;
      }
      const processor = new AttemptResultProcessor({ repository, controller, tickets, audit, onTransition: async () => {} });
      if (scenario === 'passing') {
        expect(result, result.reason).toMatchObject({ ok: true, wikiEntryIds: expect.arrayContaining([seeded.created]) });
        expect(runTests).toHaveBeenCalledTimes(1);
        expect(await processor.process({ phase, work, steps: graph.steps, result })).toMatchObject({ action: 'continue' });
        expect(await repository.read(bug.id)).toMatchObject({ state: 'closed', verificationRecords: [expect.anything()] });
      } else {
        expect(result).toMatchObject({ ok: false, failure: { code: 'framework_execution_failed', retryable: false },
          failureLog: expect.stringContaining('fixture reporter context failed') });
        expect(runTests).not.toHaveBeenCalled();
        expect(responses).not.toHaveBeenCalled();
        expect(await processor.process({ phase, work, steps: graph.steps, result })).toMatchObject({ action: 'stop',
          stop: { code: 'framework_execution_failed', ticketName: bug.name } });
        expect(await repository.read(bug.id)).toMatchObject({ state: 'deliver', attempts: routed.ticket.attempts,
          activeAssignmentId: routed.assignment.id, verificationRecords: [] });
        expect((await tickets.actorById(reporterId)).activeAssignmentIds).not.toContain(routed.assignment.id);
        expect(await repository.read(verifier.id)).toMatchObject({ state: 'pending', pendingReason: 'interrupted' });
        const objects = await repository.list({ objectType: 'ticket', projectId: graph.project.id });
        expect(objects.filter(item => item.objectType === 'ticket' && item.type === 'bug').map(item => item.id)).toEqual([bug.id]);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('a legacy CR returning to its target Step', () => {
  it.each([0, 1])('uses the current gate even after a retained reporter rejection (pytest exit %s)', async replacementExit => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-cr-stage-gate-')));
    try {
      const plan = samplePlan();
      const source = plan.steps.find(step => step.phase === 'DETAILED_DESIGN')!;
      const target = plan.steps.find(step => step.phase === 'INTEGRATION_TEST')!;
      target.tools = ['read_file', 'run_tests'];
      const report = target.outputs[0]!;
      const baselineTest = source.outputs.find(file => file.endsWith('.py'))!;
      const container = new ProjectContainer(path.join(root, 'project'));
      const { workspace } = container.canonical();
      await workspace.writeFile(report, '# Integration report\nValidate the accepted calculation.\n');
      await workspace.writeFile(testPlanDocForIteration('INTEGRATION_TEST', 'P1')!, '# Integration test plan\nValidate the CLI pipeline.\n');
      await workspace.writeFile(baselineTest, 'from src.main import calculate\n\ndef test_calculation():\n    assert calculate(1) == 1\n');
      await workspace.writeFile('src/main.py', 'def calculate(value):\n    return value\n');
      const git = new GitService(workspace);
      await git.raw().init();
      await git.raw().addConfig('commit.gpgsign', 'false');
      await git.snapshot(target.id, 0, 'Start from the current integration candidate');

      const graph = materializeProjectGraph({ draft: plan, topic: 'Document the integration results.', projectName: 'cr-stage-gate' });
      const repository = new DomainObjectRepository(container.state);
      await repository.load();
      await new ProjectGraphPersistenceService(repository).persistGraph(graph);
      const phase = graph.phases[0]!;
      const sourceStep = graph.steps.find(step => step.type === source.phase)!;
      const targetStep = graph.steps.find(step => step.type === target.phase)!;
      const registration = new TicketRegistrationService(repository);
      const creator = await registration.discovererActorIdForStep(sourceStep.id);
      const sourceStory = graph.tickets.find(ticket => ticket.type === 'story' && ticket.stepId === sourceStep.id)!;
      const workflow = new TicketWorkflow(repository);
      const request = await workflow.openChangeRequest({
        changeKind: 'work-correction', creatorActorId: creator, sourceTicketIds: [sourceStory.id],
        triggerStepId: sourceStep.id, sourceStepId: sourceStep.id, targetStepId: targetStep.id, propagationStepIds: [targetStep.id],
        contractDelta: { summary: 'Replay the frozen integration gate.', before: [], after: ['The accepted integration case passes.'], affectedArtifacts: [report] },
        implementationPlan: ['Replay the accepted case and read the retained report.'], verificationGate: ['The frozen integration tests pass.'],
      });

      const propagation = vi.fn(async (): Promise<never> => { throw new Error('Local closure cannot ask the propagation model'); });
      const controller = new ProjectController(repository, { reviewTicket: propagation });
      const start = async () => controller.start({ phase, step: targetStep,
        ticket: (await registration.routeAndAssign(request.id)).ticket });
      const configPath = path.join(root, 'config.yaml');
      await fs.writeFile(configPath, YAML.stringify({ llm: {
        providers: { local: { type: 'openai', api_key: '', model: 'fixture-model', context_window: 131072 } },
        pools: Object.fromEntries(DEFAULT_MODEL_POOLS.map(role => [role, ['local']])), fallbacks: [],
      }, agent: {} }));
      const { config } = await loadConfigWithPath(configPath);
      const audit = new AuditLogger({ root: container.root, stateRoot: container.state.root, command: 'cr-stage-gate' });
      await audit.start();
      const effects = vi.fn(async (): Promise<never> => { throw new Error('Unexpected sandbox action'); });
      let exitCode = 0;
      const runTests = vi.fn<Sandbox['runTests']>(async () => ({
        exitCode, stdout: exitCode ? '1 failed in 0.01s\n' : '1 passed in 0.01s\n', stderr: '', timedOut: false, durationMs: 10,
      }));
      const sandbox: Sandbox = { kind: 'subprocess', build: vi.fn(async () => ({ rebuilt: false, reason: 'No dependency change.' })),
        exec: effects, runProgram: effects, runTests, installDeps: effects };
      const turns: object[] = [];
      const requestPort = fixtureExecutionRequest({ name: 'fixture-model', chat: async () => {
        const next = turns.shift();
        if (!next) throw new Error('Unexpected execution turn');
        return JSON.stringify(next);
      } });
      const runner = new DomainAttemptRunner({ workspace, git, sandbox, router: new LLMRouter(config, audit),
        audit, repository, plugins: new PluginHost(), maxDebugRoundsPerStep: 4, requestPermission: async () => ({ approved: true }),
        executionRequests: () => requestPort,
      }, plan.language);
      await runner.initialize();
      const execute = (work: Awaited<ReturnType<typeof start>>) => {
        const projection = projectExecutionPlan(plan, work.phase, graph.steps);
        turns.push({ thoughts: 'Run the frozen integration suite.', actions: [{ tool: 'run_tests', args: {} }], done: false }, {
          thoughts: 'Record the scope of this replay.', actions: [], done: true,
          changeRequestDisposition: { outcome: 'applied', reasonCategory: 'contract-applied',
            rationale: 'The report documents the integration pipeline.', inspectedArtifacts: [report], evidence: [report] },
          qualityAssessment: { completion: 1, upstreamAlignment: 1, metrics: { testCasePassRate: 1, interfaceCoverage: 1, integrationScenarioCoverage: 1 },
            tolerance: { failedTests: 0, skippedTests: 0, warnings: 0 }, evidence: [report, baselineTest], gaps: [], blockedBy: [], unavailableMetrics: [] },
        });
        return runner.run({ plan: projection.plan, executionStep: projection.byDomainStepId.get(targetStep.id)!,
          domainStep: work.step, ticket: work.ticket, mode: 'change-request' });
      };
      const originalWork = await start();
      const original = await execute(originalWork);
      expect(original, original.reason).toMatchObject({ ok: true, changedFiles: [], assessment: { passed: true } });
      const delivery = await workflow.deliverForReview({ ticketId: request.id, stepId: targetStep.id,
        qualityAssessmentId: original.assessment!.id, summary: 'Original passing gate', entries: [], commit: original.commit });
      await repository.update(TicketSchema.parse({
        ...delivery, ...reviseObjectEnvelope(delivery), reporterActorId: creator,
      }), delivery.state);
      const rejected = await workflow.recordAcceptance(request.id, creator, {
        kind: 'ticket-acceptance', decision: 'needs-evidence', reason: 'A different verification Step has not attached its own evidence.',
        evidenceRefs: [delivery.deliveries.at(-1)!.assessmentId], propagation: null,
      });
      await new TicketLifecycleService(repository).transition(request.id, 'reopened');

      exitCode = replacementExit;
      const replacementWork = await start();
      const replacement = await execute(replacementWork);
      expect(runTests.mock.calls.map(([args]) => args)).toEqual([[baselineTest], [baselineTest]]);
      if (replacementExit === 0) {
        expect(replacement, replacement.reason).toMatchObject({ ok: true, changedFiles: [], assessment: { passed: true } });
        expect(await git.raw().diff([original.commit!, replacement.commit!])).toBe('');
        const processor = new AttemptResultProcessor({ repository, controller, tickets: registration, audit, onTransition: async () => {} });
        await expect(processor.process({ phase, work: replacementWork, steps: graph.steps, result: replacement }))
          .resolves.toMatchObject({ action: 'continue' });
        const closed = await repository.read(request.id);
        expect(closed).toMatchObject({ state: 'closed', acceptanceRecords: rejected.acceptanceRecords });
        if (closed.objectType !== 'ticket' || closed.type !== 'change-request') throw new Error('Expected CR');
        const verifiedDelivery = closed.deliveries.at(-1);
        expect(verifiedDelivery).toMatchObject({ assessmentId: replacement.assessment!.id });
        expect(closed.stageClosure).toMatchObject({ deliveryRequestId: verifiedDelivery!.requestId });
      } else {
        expect(replacement, replacement.reason).toMatchObject({ ok: false });
        expect(await repository.read(request.id)).toMatchObject({ state: 'in_progress', deliveries: delivery.deliveries,
          acceptanceRecords: rejected.acceptanceRecords });
      }
      expect(propagation).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('required outputs on a functional CR candidate', () => {
  const guide = 'docs/operator-guide.md';
  const summary = 'docs/acceptance-summary.md';
  const existing = 'docs/delivery-notes.md';
  const existingContent = '# Delivery notes\nKeep the accepted operating procedure.\n';
  const guideContent = '# Operator guide\nStart the calculation via its CLI.\n';
  const summaryContent = '# Acceptance summary\nThe accepted calculation case passes.\n';
  const runBaseline = {
    thoughts: 'Run the frozen acceptance case before recording its results.',
    actions: [{ tool: 'run_tests', args: {} }], done: false,
  };

  it.each(['mixed', 'report-only', 'stale', 'changed-candidate', 'timed-out'] as const)(
    'routes the independent diagnoses of a failed CR gate with %s evidence', async scenario => {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-cr-findings-')));
      try {
        const candidate = await setupFunctionalCandidate(root, [], existingContent);
        const supplement = verificationSupplementRoot({ id: candidate.targetStep.id, iterationId: 'P1', phase: 'FUNCTIONAL_TEST' }) + 'test_limits.py';
        await candidate.workspace.writeFile(supplement, 'def test_limits():\n    assert False\n\ndef test_expectation():\n    assert False\n');
        await candidate.git.snapshot(candidate.targetStep.id, 0, 'Freeze the supplemental case');
        const failedCase = supplement + '::test_limits';
        const expectationCase = scenario === 'mixed' ? supplement + '::test_expectation' : failedCase;
        const failedCases = [...new Set([failedCase, expectationCase])];
        candidate.runTests.mockImplementation(async args => {
          expect(args).toContain(supplement);
          return { exitCode: 1, stdout: failedCases.map(selector => `FAILED ${selector} - AssertionError`).join('\n'), stderr: '',
            timedOut: scenario === 'timed-out', durationMs: 1 };
        });
        const findings = [
          { category: 'product-defect', code: 'boundary_value', target: 'code', affectedArtifacts: ['src/main.py'], testSelectors: [failedCase] },
          { category: 'test-defect', code: 'wrong_expectation', target: 'current-step', affectedArtifacts: [supplement], testSelectors: [expectationCase] },
          { category: 'quality-shortfall', code: 'report_outdated', target: 'current-step', affectedArtifacts: [candidate.report] },
        ].filter(finding => scenario !== 'report-only' || finding.category === 'quality-shortfall')
          .map(finding => ({ ...finding, summary: finding.code, evidence: [failedCase], dependencyPackages: [] }));
        const qualityAssessment = { metrics: { functionalCoverage: 1, requirementCoverage: 1, endToEndPassRate: 0 },
          evidence: [failedCase], gaps: [], findings };
        const gate = scenario === 'stale' ? { ...runBaseline, qualityAssessment } : runBaseline;
        const writes = scenario === 'changed-candidate' ? [{ done: false, thoughts: 'Revise the report.',
          actions: [{ tool: 'replace_in_file', args: { path: candidate.report, find: candidate.originalReport,
            replace: '# Updated report\nThe measurement changed.\n', expectedCount: 1 } }] }] : [];
        const { result, work } = await candidate.execute(gate, ...writes, {
          thoughts: 'Report the mixed findings from the frozen gate.', done: true, actions: [],
          changeRequestDisposition: { outcome: 'not-applicable', reasonCategory: 'already-aligned',
            rationale: 'The original change is present.', inspectedArtifacts: [candidate.report], evidence: [candidate.report] },
          ...(scenario === 'stale' ? {} : { qualityAssessment }),
        });
        if (scenario === 'stale' || scenario === 'timed-out') {
          expect(result, result.reason).toMatchObject({ ok: false, gateFindings: [], failure: { code: 'test_command_failed' } });
          return;
        }
        if (scenario === 'changed-candidate') {
          const calls = result.executor!.toolCalls;
          expect(calls.map(call => [call.tool, call.ok])).toEqual([['run_tests', false], ['replace_in_file', true], ['run_tests', false]]);
          expect(result.executor!.diagnosedTestCallId).toBe(calls[2]!.callId);
          expect(result.gateFindings).toEqual(findings);
          return;
        }
        expect(result, result.reason).toMatchObject({ ok: false, failure: { code: 'test_command_failed' },
          gateFindings: findings, testOutcomes: [expect.objectContaining({ status: 'failed', failedTests: failedCases })] });
        expect(result.failureLog).toContain('report_outdated');
        await candidate.process(work, result);
        const tickets = await candidate.repository.list({ objectType: 'ticket' });
        const children = tickets.filter(ticket => ticket.objectType === 'ticket' && ticket.parentTicketId === work.ticket.id);
        if (scenario === 'report-only') {
          expect(children).toMatchObject([{ type: 'bug', failure: { code: 'test_command_failed' } }]);
          return;
        }
        expect(children).toHaveLength(2);
        expect(children).toEqual(expect.arrayContaining([
          expect.objectContaining({ type: 'bug', failure: expect.objectContaining({ targetStepType: 'CODE', code: 'boundary_value' }),
            verificationContract: expect.objectContaining({ testSelectors: [failedCase] }) }),
          expect.objectContaining({ type: 'bug', failure: expect.objectContaining({ targetStepType: 'FUNCTIONAL_TEST' }),
            verificationContract: expect.objectContaining({ testSelectors: [expectationCase] }) }),
        ]));
        expect(await candidate.repository.read(work.ticket.id)).toMatchObject({ state: 'pending', deliveries: [] });
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it('commits newly delivered exact outputs on a rejected attempt and on its successful retry', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-cr-candidate-')));
    try {
      const candidate = await setupFunctionalCandidate(root, [`./${guide}`, summary, existing], existingContent);
      const { canonical, git, workspace, report, originalReport, baseline, ticketId, repository, runTests, send } = candidate;
      const revisedReport = '# Functional report\nThe revised acceptance criteria were exercised.\n';
      const { result: rejected } = await candidate.execute(runBaseline, {
        thoughts: 'Update the acceptance report and start the remaining delivery.',
        actions: [
          { tool: 'write_file', args: { path: `${guide}/stray.txt`, content: 'This is outside the exact grant.\n' } },
          { tool: 'write_file', args: { path: guide, content: guideContent } },
          { tool: 'replace_in_file', args: { path: report, find: originalReport, replace: revisedReport, expectedCount: 1 } },
          { tool: 'replace_in_file', args: { path: existing, find: existingContent, replace: summaryContent, expectedCount: 1 } },
        ],
        done: false,
      });
      expect(rejected.executor?.toolCalls, rejected.failureLog ?? rejected.reason).toEqual([
        expect.objectContaining({ tool: 'run_tests', ok: true }),
        expect.objectContaining({ tool: 'write_file', ok: false, code: 'write_denied' }),
        expect.objectContaining({ tool: 'write_file', ok: true }),
        expect.objectContaining({ tool: 'replace_in_file', ok: true }),
        expect.objectContaining({ tool: 'replace_in_file', ok: false, code: 'write_denied' }),
      ]);
      expect(rejected, rejected.reason).toMatchObject({ ok: false, commit: expect.any(String) });
      expect(rejected.reason).toContain(summary);
      await expect(git.raw().show([`${rejected.commit}:${guide}`])).resolves.toBe(guideContent);
      expect(await git.raw().show([`${rejected.commit}:${report}`])).toBe(revisedReport);
      expect(await workspace.exists(summary)).toBe(false);

      send.mockClear();
      const { result: verified } = await candidate.execute(runBaseline, {
        thoughts: 'Complete the remaining acceptance summary and leave the existing guide intact.',
        actions: [{ tool: 'write_file', args: { path: summary, content: summaryContent } }],
        done: false,
      }, {
        thoughts: 'Confirm the candidate covers the revised acceptance criteria.', actions: [], done: true,
        changeRequestDisposition: { outcome: 'applied', reasonCategory: 'contract-applied',
          rationale: 'The revised acceptance criteria are recorded and the functional case passed.',
          inspectedArtifacts: [report, guide, summary], evidence: [report, summary] },
        qualityAssessment: { completion: 1, upstreamAlignment: 1,
          metrics: { endToEndPassRate: 1, functionalCoverage: 1, requirementCoverage: 1 },
          tolerance: { failedTests: 0, skippedTests: 0, warnings: 0 },
          evidence: [report, guide, summary], gaps: [], blockedBy: [], unavailableMetrics: [] },
      });
      expect(verified, verified.reason).toMatchObject({ ok: true, commit: expect.any(String), changedFiles: [summary] });
      const retryWrites = send.mock.calls[0]![0].payload.promptContext.ctx.allowedWrites;
      expect(retryWrites).toEqual(expect.arrayContaining([report, summary]));
      expect(retryWrites).not.toContain(guide);
      expect(verified.executor?.toolCalls).toEqual([
        expect.objectContaining({ tool: 'run_tests', ok: true }),
        expect.objectContaining({ tool: 'write_file', ok: true }),
      ]);
      expect(runTests.mock.calls.map(([args]) => args)).toEqual([[baseline], [baseline]]);
      expect(await git.raw().show([`${verified.commit}:${guide}`])).toBe(guideContent);
      expect(await git.raw().show([`${verified.commit}:${summary}`])).toBe(summaryContent);
      expect(await git.raw().show([`${verified.commit}:${existing}`])).toBe(existingContent);
      expect(await repository.read(ticketId)).toMatchObject({ commits: expect.arrayContaining([
        expect.objectContaining({ revision: rejected.commit, kind: 'attempt' }),
        expect.objectContaining({ revision: verified.commit, kind: 'verified' }),
      ]) });
      expect(await canonical.exists(guide)).toBe(false);
      expect(await canonical.exists(summary)).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('stops on an existing empty required output outside the CR delta without spending an attempt', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-cr-preflight-')));
    try {
      const candidate = await setupFunctionalCandidate(root, [existing], '');
      const { repository, projectId, ticketId, targetStep } = candidate;
      const ticketIds = async () => (await repository.list({ objectType: 'ticket', projectId })).map(ticket => ticket.id).sort();
      const initialTickets = await ticketIds();
      const { result, work } = await candidate.execute();
      expect(result, result.reason).toMatchObject({ ok: false, changedFiles: [], failure: {
        code: 'required_output_not_writable', retryable: false, switchProvider: false,
      } });
      expect(result.failureLog).toContain(existing);
      expect(candidate.openRequest).not.toHaveBeenCalled();
      expect(candidate.chat).not.toHaveBeenCalled();
      expect(candidate.runTests).not.toHaveBeenCalled();
      expect(await candidate.workspace.readFile(existing)).toBe('');
      expect((await candidate.git.raw().status()).isClean()).toBe(true);
      expect(work.ticket.attempts).toBeGreaterThan(0);
      expect(work.step.attempts).toBeGreaterThan(0);
      await expect(candidate.process(work, result)).resolves.toMatchObject({ action: 'stop', stop: {
        code: 'framework_execution_failed', ticketName: work.ticket.name, detail: expect.stringContaining(existing),
      } });
      expect(await ticketIds()).toEqual(initialTickets);
      expect(await repository.read(ticketId)).toMatchObject({ state: 'pending', pendingReason: 'interrupted', attempts: work.ticket.attempts - 1 });
      expect(await repository.read(targetStep.id)).toMatchObject({ state: 'pending', pendingReason: 'interrupted', attempts: work.step.attempts - 1 });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('stops before generation when a missing output would be ignored by Git', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-cr-ignored-output-')));
    try {
      const candidate = await setupFunctionalCandidate(root, [summary], existingContent, [summary]);
      const { result } = await candidate.execute();
      expect(result.failure).toMatchObject({ code: 'required_output_not_writable', details: { blocked: [
        { path: summary, reason: expect.stringContaining('ignored') },
      ] } });
      expect(candidate.openRequest).not.toHaveBeenCalled();
      expect(await candidate.workspace.exists(summary)).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  async function setupFunctionalCandidate(root: string, additionalOutputs: string[], deliveryNotes: string, ignored: string[] = []) {
    const plan = samplePlan();
    const source = plan.steps.find(step => step.phase === 'REQUIREMENT_ANALYSIS')!;
    const target = plan.steps.find(step => step.phase === 'FUNCTIONAL_TEST')!;
    target.tools = ['read_file', 'write_file', 'replace_in_file', 'run_tests'];
    const report = phaseDocForIteration('FUNCTIONAL_TEST', 'P1')!;
    const originalReport = '# Functional report\nExercise the original contract.\n';
    const container = new ProjectContainer(path.join(root, 'project'));
    const { workspace: canonical } = container.canonical();
    if (ignored.length > 0) await canonical.writeFile('.gitignore', `${ignored.join('\n')}\n`);
    for (const output of target.outputs) await canonical.writeFile(output, originalReport);
    target.outputs.push(...additionalOutputs);
    const baseline = source.outputs.find(file => file.endsWith('.py'))!;
    await canonical.writeFile(existing, deliveryNotes);
    await canonical.writeFile(testPlanDocForIteration('FUNCTIONAL_TEST', 'P1')!, '# Functional test plan\nValidate the CLI calculation.\n');
    await canonical.writeFile('src/main.py', 'def calculate(value):\n    return value\n');
    await canonical.writeFile(baseline, 'from src.main import calculate\n\ndef test_calculation():\n    assert calculate(1) == 1\n');
    const canonicalGit = new GitService(canonical);
    await canonicalGit.raw().init();
    await canonicalGit.raw().addConfig('commit.gpgsign', 'false');
    await canonicalGit.snapshot(target.id, 0, 'Accept the initial functional report');

    const graph = materializeProjectGraph({ draft: plan, topic: 'Deliver a verified calculation.', projectName: 'cr-candidate' });
    const repository = new DomainObjectRepository(container.state);
    await repository.load();
    await new ProjectGraphPersistenceService(repository).persistGraph(graph);
    const phase = graph.phases[0]!;
    const sourceStep = graph.steps.find(step => step.type === source.phase)!;
    const targetStep = graph.steps.find(step => step.type === target.phase)!;
    const registration = new TicketRegistrationService(repository);
    const creator = await registration.discovererActorIdForStep(sourceStep.id);
    const sourceStory = graph.tickets.find(ticket => ticket.type === 'story' && ticket.stepId === sourceStep.id)!;
    const request = await new TicketWorkflow(repository).openChangeRequest({
      changeKind: 'work-correction', creatorActorId: creator, sourceTicketIds: [sourceStory.id],
      triggerStepId: sourceStep.id, sourceStepId: sourceStep.id, targetStepId: targetStep.id, propagationStepIds: [targetStep.id],
      contractDelta: { summary: 'Apply the revised functional criteria.', before: [], after: ['The revised acceptance case passes.'], affectedArtifacts: [report] },
      implementationPlan: ['Update the report and finish the functional delivery.'], verificationGate: ['The functional tests pass.'],
    });
    const controller = new ProjectController(repository);
    const handle = container.ticket(request.id, 'functional-cr-candidate');
    await fs.mkdir(path.dirname(handle.workspace.root), { recursive: true });
    await canonicalGit.raw().raw(['worktree', 'add', '-b', handle.branch, handle.workspace.root]);
    const git = new GitService(handle.workspace);

    const configPath = path.join(root, 'config.yaml');
    await fs.writeFile(configPath, YAML.stringify({ llm: {
      providers: { local: { type: 'openai', api_key: '', model: 'fixture-model', context_window: 131072 } },
      pools: Object.fromEntries(DEFAULT_MODEL_POOLS.map(role => [role, ['local']])), fallbacks: [],
    }, agent: {} }));
    const { config } = await loadConfigWithPath(configPath);
    const audit = new AuditLogger({ root: container.root, stateRoot: container.state.root, command: 'cr-candidate' });
    await audit.start();
    const effects = vi.fn(async (): Promise<never> => { throw new Error('Unexpected sandbox action'); });
    const runTests = vi.fn<Sandbox['runTests']>(async () => ({
      exitCode: 0, stdout: '1 passed in 0.01s\n', stderr: '', timedOut: false, durationMs: 10,
    }));
    const sandbox: Sandbox = { kind: 'subprocess', build: async () => ({ rebuilt: false, reason: 'No dependency change.' }),
      exec: effects, runProgram: effects, runTests, installDeps: effects };
    const turns: object[] = [];
    const chat = vi.fn(async () => JSON.stringify(turns.shift() ?? {
      thoughts: 'The attempt ended without finishing the remaining output.', actions: [], done: false,
    }));
    const requestPort = fixtureExecutionRequest({ name: 'fixture-model', chat });
    const send = vi.fn(requestPort.send);
    const openRequest = vi.fn(() => ({ ...requestPort, send }));
    const runner = new DomainAttemptRunner({ workspace: canonical, git: canonicalGit, sandbox,
      resolveScope: async () => ({ kind: handle.kind, workspace: handle.workspace, git, sandbox }),
      router: new LLMRouter(config, audit), audit, repository, plugins: new PluginHost(), maxDebugRoundsPerStep: 4,
      requestPermission: async () => ({ approved: true }), executionRequests: openRequest,
    }, plan.language);
    await runner.initialize();
    const execute = async (...responses: object[]) => {
      turns.splice(0, turns.length, ...responses);
      const work = await controller.start({ phase, step: targetStep, ticket: (await registration.routeAndAssign(request.id)).ticket });
      const projection = projectExecutionPlan(plan, work.phase, graph.steps);
      const result = await runner.run({ plan: projection.plan, executionStep: projection.byDomainStepId.get(targetStep.id)!,
        domainStep: work.step, ticket: work.ticket, mode: 'change-request' });
      return { result, work };
    };
    const processor = new AttemptResultProcessor({ repository, controller, tickets: registration, audit, onTransition: async () => {} });
    const process = (work: Awaited<ReturnType<typeof execute>>['work'], result: AttemptResult) =>
      processor.process({ phase: work.phase, work, steps: graph.steps, result });
    return { canonical, workspace: handle.workspace, git, report, originalReport, baseline,
      projectId: graph.project.id, ticketId: request.id, targetStep, repository, openRequest, send, chat, runTests, execute, process };
  }
});

function samplePlan() {
  const specification: Array<{ phase: Phase; outputs: string[]; inputs?: string[] }> = [
    { phase: 'REQUIREMENT_ANALYSIS', outputs: [phaseDocForIteration('REQUIREMENT_ANALYSIS', 'P1')!,
      testPlanDocForIteration('FUNCTIONAL_TEST', 'P1')!, 'tests/test_functional.py'] },
    { phase: 'HIGH_LEVEL_DESIGN', outputs: [phaseDocForIteration('HIGH_LEVEL_DESIGN', 'P1')!, 'tests/test_module.py'] },
    { phase: 'DETAILED_DESIGN', outputs: [phaseDocForIteration('DETAILED_DESIGN', 'P1')!, 'tests/test_integration.py'] },
    { phase: 'CODE', outputs: ['src/main.py', 'tests/test_unit.py'] },
    { phase: 'UNIT_TEST', outputs: [phaseDocForIteration('UNIT_TEST', 'P1')!], inputs: ['tests/test_unit.py'] },
    { phase: 'INTEGRATION_TEST', outputs: [phaseDocForIteration('INTEGRATION_TEST', 'P1')!], inputs: ['tests/test_integration.py'] },
    { phase: 'MODULE_TEST', outputs: [phaseDocForIteration('MODULE_TEST', 'P1')!], inputs: ['tests/test_module.py'] },
    { phase: 'FUNCTIONAL_TEST', outputs: [phaseDocForIteration('FUNCTIONAL_TEST', 'P1')!], inputs: ['tests/test_functional.py'] },
  ];
  return buildPlan({ requirementDigest: 'Deliver an accepted calculation.', globalPrompt: '', projectType: 'application',
    complexityAssessment: { level: 'simple', rationale: 'One calculation module.', splitRecommended: false, userForcedPhaseSplit: false },
    implementationPhases: [{ id: 'P1', title: 'Calculation', objective: 'Deliver accepted calculations.', status: 'current',
      scope: ['Calculation'], deliverables: ['Working calculation'], dependsOn: [] }], dependencies: [],
    steps: specification.map((entry, index) => ({ ...entry, id: `S${String(index + 1).padStart(3, '0')}`, iterationId: 'P1',
      title: entry.phase, description: `Deliver ${entry.phase}.`, systemPrompt: 'Preserve the accepted calculation contract.',
      tools: ['read_file'], inputs: entry.inputs ?? [], dependsOn: index ? [`S${String(index).padStart(3, '0')}`] : [],
      acceptance: 'The owned contract passes.', maxAttempts: 1 })) }, { language: 'python', intent: 'greenfield' });
}
