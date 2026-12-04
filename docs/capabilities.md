# Capabilities

Each capability is implemented by real modules in `engine/src/`, exposed through both the CLI (`engine/src/cli.js`) and the MCP server (`engine/src/server.js`). All names below were verified against those two files. Capabilities compose; none replaces the host agent's execution role.

### Original capability names

| Original name | Section |
|---|---|
| **Advanced Memory Intelligence** | 1. Persistent Project Memory |
| **Self-Improving Learning** | 2. Continuous Session Understanding and Learning + Phase A–F post-task learning |
| **Autonomous Coding Optimization** | 3. Controlled Multi-Agent Engineering + Phases 18–28 |

### Phase A–F post-task learning (additive to capability 2)

**Modules (verified):** `learningEngine.js`, `learningPipeline.js`, `learningExperience.js`, `learningIntelligence.js`, `learningIntegration.js`, `taskCompletion.js`, `memoryBridge.js`, `skillEvolution.js`, `learningReport.js`.

**CLI (verified):** `task-complete`, `learning-report`, `learning-summary`, `learning-summary-ack`.

**MCP (verified):** `task_complete`, `learning_report`.

**Guarantees:** evidence-gated completion; automatic project memory creation at confidence ≥ 0.85 with `verified=false`; project-scope skill evolution with backups/atomic writes/rollback; JSON + Markdown reports; next-prompt summary delivery. Phase F verified the central path in genuine isolated OpenCode sessions; immediate host messaging was not observed.

## 1. Persistent Project Memory

Remember verified decisions, project conventions, relationships, and context across sessions — scoped to a project, ranked by quality, and never injected wholesale.

**Modules (verified):** `core.js`, `memoryScope.js`, `memoryLifecycle.js`, `memoryImportance.js`, `memoryConsolidation.js`, `memoryRecovery.js`, `memoryGovernance.js`, `memoryAuthorization.js`, `memoryIntelligence.js`, `intelligence.js`, `contextRetrieval.js`, `contextRanker.js`, `taskClassifier.js`, `injectionBudget.js`, `injectionAudit.js`, `contextPackage.js`, `contextIntel.js`, `decisionIntel.js`, `relationshipIntel.js`, `knowledgeQuality.js`, `contextUpdate.js`, `patterns.js`, `patterns-v2.js`, `consolidation.js`, `dataQuality.js`, `retrievalFeedback.js`, `usefulnessSignals.js`.

**CLI commands (verified):** `context`, `context-package`, `context-inject`, `context-task`, `context-injection-report`, `context-project`, `context-project-upsert`, `context-decisions`, `context-decision-record`, `context-relationships`, `context-retrieve`, `context-quality`, `context-updates`, `context-update-run`, `context-audit`, `memory-lifecycle-status`, `memory-lifecycle-maintenance`, `memory-lifecycle-report`, `memory-version-history`, `memory-restore-version`, `memory-archive-safe`, `memory-restore-archived`, `memory-importance-explain`, `memory-freshness`, `memory-consolidation-candidates`, `memory-contradictions`, `global-classification`, `scope-propose`, `scope-reviews`, `scope-approve`, `scope-reject`, `scope-rollback`, `maintenance-issues`, `quality-score`, `retrieval-explain`, `learning-evidence`, `memory-archive`, `memory-restore`, `analyze-quality`, `pattern-quality`, `consolidation-backlog`, `consolidation-coverage`.

**MCP tools (verified, representative):** `memory_status`, `memory_search`, `memory_save`, `memory_update`, `memory_get`, `memory_list`, `memory_delete`, `memory_project_context`, `memory_versions`, `memory_semantic_search`, `memory_find_contradictions`, `memory_detect_duplicates`, `memory_assess_quality`, `memory_lifecycle`, `memory_quality_score`, `memory_retrieval_explain`, `memory_archive`, `memory_restore`, `context_inject`, `context_task_classify`, `context_project_get`, `context_project_upsert`, `context_decisions_search`, `context_decision_record`, `context_relationship_get`, `context_quality_get`, `context_retrieve_task`, `context_update_run`, `context_audit`, `global_classification_report`, `scope_corrections_propose`, `scope_review_approve`, `scope_review_reject`, `scope_review_rollback`.

**Guarantees:** hybrid FTS + trigram + vector retrieval, budgeted untrusted-data block, explicit global eligibility, version history, proposals-only consolidation, no auto-merge.

## 2. Continuous Session Understanding and Learning

Understand sessions as connected, evidence-graded events; learn reusable experiences from verified outcomes; recover and retry idempotently.

**Modules (verified):** `sessionUnderstanding.js`, `sessionExperience.js`, `developmentGoal.js`, `debuggingExperience.js`, `experienceStore.js`, `transcript.js`, `automation.js`, `learn.js`, `roles.js`, `semanticUnderstanding.js`, `errorLearning.js`, `adaptiveRetrieval.js`, `learningExperience.js`, `learningIntelligence.js`, `learningIntegration.js`, `learningPipeline.js`, `learningEngine.js`, `learning10.js`, `optimizer.js`, `adaptiveCalibration.js`, `phase13Report.js`, `consolidationReport.js`.

**CLI commands (verified):** `transcript-append`, `transcript-read`, `automate`, `automation-status`, `automation-retry`, `automation-recover`, `automation-recover-if-due`, `automation-recover-events`, `learn`, `import`, `enrich`, `raw-session`, `session-understanding-run`, `session-continuity`, `session-experiences`, `learning-status`, `learning-run`, `learning-explain`, `learning-advice`, `learning-maintenance`, `learning-feedback`, `learning-feedback-apply`, `learning-patterns`, `learning-records`, `learning-pipeline-status`, `learning-pipeline-retry`, `semantic-analyze`, `semantic-observations`, `error-analyze`, `error-report`, `observe`, `strategy-evaluate`, `feedback`, `quality-provenance`, `quality-dry-run`, `intelligence-report`, `adapt-outcome`, `adapt-recommendation`, `adapt-prediction`, `adapt-decomposition`, `adapt-agent`, `adapt-retrieval`, `adapt-failures`, `adapt-quality`, `adapt-propose`, `adapt-review-calibration`, `adapt-apply-calibration`, `adapt-rollback-calibration`, `adapt-proposals`, `adapt-report`.

**MCP tools (verified, representative):** `automation_run`, `automation_status`, `automation_retry`, `automation_recover`, `automation_recover_events`, `session_understanding_run`, `session_continuity_get`, `session_experiences_search`, `session_semantic_analyze`, `session_semantic_observations`, `error_record_failure`, `error_record_fix`, `error_observe_recurrence`, `error_fix_report`, `learning_status`, `learning_run`, `learning_explain`, `learning_advice`, `learning_maintenance`, `learning_feedback_record`, `learning_feedback_apply`, `learning_patterns`, `learning_records`, `learning_pipeline_status`, `learning_pipeline_retry`, `learning_record_task`, `learning_record_attempt`, `learning_record_outcome`, `learning_capture_outcomes`, `learning_self_improvement_report`, `optimizer_autonomy_status`, `optimizer_recommendations`, `optimizer_decide`, `adapt_*`.

**Guarantees:** durable redacted transcripts with sequence guards; assistant claims never verified; root causes stay hypothetical without tool evidence; LEVEL 1 and `HARNESS_SEMANTIC_LLM=0` by default; feedback and calibration require approval.

## 3. Controlled Multi-Agent Engineering

Plan and coordinate work across agents with project-scoped context, file ownership, evidence-required validation, and a workflow state machine that dispatches only with single-use approval.

**Modules (verified):** `agentOrchestrator.js`, `taskDecomposition.js`, `agentRegistry.js`, `agentCoordination.js`, `agentContext.js`, `agentConflicts.js`, `agentValidation.js`, `agentIntegration.js`, `agentWorkflowLearning.js`, `controlledWorkflow.js`, `workflowApproval.js`, `workflowStateMachine.js`, `workflowDispatcher.js`, `opencodeRunAdapter.js`, `workflowMonitor.js`, `workflowRecovery.js`, `workflowValidation.js`, `testExecution.js`, `workflowTemplates.js`.

**CLI commands (verified):** `agent-plan`, `agent-plan-status`, `agent-report`, `agent-resume`, `agent-explain`, `agent-discover`, `agent-claim`, `agent-complete`, `agent-fail`, `agent-context`, `agent-conflicts`, `agent-validate`, `agent-integrate`, `workflow-templates`, `workflow-create`, `workflow-approve`, `workflow-approvals`, `workflow-dispatch`, `workflow-status`, `workflow-validate`, `workflow-recover`, `workflow-test`, `workflow-feedback`, `workflow-report`.

**MCP tools (verified):** `agent_plan_create`, `agent_plan_status`, `agent_report`, `agent_resume`, `agent_selection_explain`, `agent_discover`, `agent_task_claim`, `agent_task_complete`, `agent_task_fail`, `agent_context_prepare`, `agent_conflicts`, `agent_result_validate`, `agent_integrate`, `workflow_templates`, `workflow_create`, `workflow_approve`, `workflow_approvals`, `workflow_dispatch`, `workflow_status`, `workflow_validate`, `workflow_recover`, `workflow_test`, `workflow_feedback`, `workflow_report`.

**Guarantees:** default `simulation` mode; `workflow-dispatch` defaults to `dry-run: true`; approval token is single-use and bound to project/plan/scope/mode/risk; replay and rebinding rejected; `process_ok` never sets `task_verified`; fixed-argument adapter with injectable spawn and no shell. Execution is handed to supported host-agent interfaces. **Real Harness-dispatched agent execution was not demonstrated in Phase 28.**

## Supporting layers (not separate capabilities)

| Layer | Modules | CLI | MCP |
|---|---|---|---|
| Source intelligence (heuristic, **no AST parser**) | `sourceIndexer.js`, `symbolGraph.js`, `codeUnderstanding.js`, `changeImpact.js`, `testMap.js`, `testSelector.js`, `codeReviewRisk.js`, `contractCheck.js`, `codeIntelligence.js` | `code-index`, `code-status`, `code-search`, `code-symbol`, `code-relationships`, `code-graph`, `code-module`, `code-impact`, `code-freshness`, `code-tests`, `code-test-recommend`, `code-review`, `code-contracts`, `code-report` | `code_*` |
| Project intelligence and management | `projectHealth.js`, `technicalDebt.js`, `projectRisk.js`, `testQuality.js`, `dependencyRisk.js`, `recommendationEngine.js`, `engineeringRoadmap.js`, `projectIntelligence.js`, `projectManagement.js`, `projectGoals.js`, `projectMilestones.js`, `projectProgress.js`, `projectContinuity.js`, `projectDependencies.js`, `projectBlockers.js`, `projectDrift.js`, `nextBestAction.js`, `projectOwnership.js`, `projectRecovery.js` | `project-intelligence-*`, `project-status`, `project-goals`, `project-milestones`, `project-progress`, `project-dependencies`, `project-blockers`, `project-briefing`, `project-drift`, `project-ownership`, `project-recovery`, `project-next-actions`, `project-report` | `project_*`, `pm_*` |
| Operational health and diagnostics | `operationalHealth.js`, `pipelineAudit.js` | `ops-health`, `pipeline-map`, `pipeline-audit`, `pipeline-processing`, `pipeline-gaps` | `ops_health`, `pipeline_*` |
| Optional LLM adapter (disabled by default) | `llm-provider.js`, `session-worker.js` | `llm-status`, `llm-usage` | `llm_status`, `llm_usage`, `llm_test`, `llm_redact`, `worker_process_session`, `worker_process_incremental`, `worker_queue_status`, `worker_retry_paused` |
