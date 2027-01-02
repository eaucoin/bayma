/**
 * The names development's telemetry is recorded under. Attributes follow OpenTelemetry's semantic
 * conventions where one fits, and what no convention covers is under `bayma.dev.`.
 * https://opentelemetry.io/docs/specs/semconv/
 */

export const ATTRIBUTE = {
  errorType: "error.type",
  urlFull: "url.full",
  processCommandArgs: "process.command_args",
  processExecutableName: "process.executable.name",
  processExitCode: "process.exit.code",
  processPid: "process.pid",
  processWorkingDirectory: "process.working_directory",
  logIostream: "log.iostream",
  vcsRepositoryUrlFull: "vcs.repository.url.full",
  vcsRefHeadName: "vcs.ref.head.name",
  vcsRefHeadRevision: "vcs.ref.head.revision",
  cicdPipelineName: "cicd.pipeline.name",
  cicdPipelineRunId: "cicd.pipeline.run.id",
  cicdPipelineRunUrlFull: "cicd.pipeline.run.url.full",
  cicdPipelineTaskName: "cicd.pipeline.task.name",
  testSuiteName: "test.suite.name",
  testCaseName: "test.case.name",
  testCaseResultStatus: "test.case.result.status",
  codeFilePath: "code.file.path",
  codeLineNumber: "code.line.number",
  command: "bayma.dev.command",
  provisionStep: "bayma.dev.provision.step",
  provisionDirectory: "bayma.dev.provision.directory",
  provisionCached: "bayma.dev.provision.cached",
  downloadLabel: "bayma.dev.download.label",
  downloadCached: "bayma.dev.download.cached",
  artifact: "bayma.dev.artifact",
  testRunner: "bayma.dev.test.runner",
} as const;

/** The instrumentation scope every signal is recorded under, and the service it is of. */
export const DEVELOPMENT = "bayma-development";
