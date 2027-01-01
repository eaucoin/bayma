/** Why Docker did not do what it was asked. */
import { Schema } from "effect";

/** What a socket that is not there, or refuses, says of why. */
const CODES = ["EACCES", "EPERM", "ECONNREFUSED", "ENOENT"] as const;
type Code = (typeof CODES)[number];

/** The code of `code`, where it is one that says what to do. */
export const codeOf = (code: string): Code | undefined =>
  CODES.find((each) => each === code);

/** DOCKER_HOST names no Unix socket. */
export class NoUnixSocket extends Schema.TaggedError<NoUnixSocket>()(
  "NoUnixSocket",
  { host: Schema.String, fallback: Schema.String },
) {
  override get message(): string {
    return `DOCKER_HOST is ${this.host}, but bayma reaches Docker only over a Unix socket: set it to unix://PATH, or unset it for ${this.fallback}`;
  }
}

/** Nothing answers on Docker's socket, as it is not there, or refuses. */
export class DockerUnreachable extends Schema.TaggedError<DockerUnreachable>()(
  "DockerUnreachable",
  {
    socketPath: Schema.String,
    code: Schema.Literals(CODES),
    /** Whether apt-get is what installs Docker here. */
    debian: Schema.Boolean,
  },
) {
  override get message(): string {
    const refused = `A Docker Engine runs here, but only root and the docker group may use ${this.socketPath}: add yourself, with sudo usermod -aG docker $USER, and sign in again`;
    const install = this.debian
      ? "with sudo apt-get install -y docker.io && sudo usermod -aG docker $USER, and sign in again"
      : "as https://docs.docker.com/engine/install/ describes";
    return {
      EACCES: refused,
      EPERM: refused,
      ECONNREFUSED: `Nothing answers on ${this.socketPath}: start Docker, with sudo systemctl start docker`,
      ENOENT: `No Docker Engine runs here (${this.socketPath} is missing): install one, ${install}; or set DOCKER_HOST to unix://PATH of the one you run`,
    }[this.code];
  }
}

/** A call was not answered, or not as Docker says it answers. */
export class DockerFailed extends Schema.TaggedError<DockerFailed>()(
  "DockerFailed",
  { call: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `Docker failed ${this.call}: ${this.reason}`;
  }
}

/** Docker refused a call: 404 for what is absent, 409 for a conflict. */
export class DockerRefused extends Schema.TaggedError<DockerRefused>()(
  "DockerRefused",
  { call: Schema.String, status: Schema.Int, reason: Schema.String },
) {
  override get message(): string {
    return `Docker answered ${this.status} to ${this.call}: ${this.reason}`;
  }
}

/** A pull that had begun ended with an error. */
export class PullFailed extends Schema.TaggedError<PullFailed>()("PullFailed", {
  repository: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `Docker could not pull ${this.repository}: ${this.reason}`;
  }
}

/** Docker cannot say how a container it watched ended. */
export class ContainerLost extends Schema.TaggedError<ContainerLost>()(
  "ContainerLost",
  { reason: Schema.String },
) {
  override get message(): string {
    return `Docker lost track of the container: ${this.reason}`;
  }
}

/** What any call may fail with. */
export type DockerError = DockerUnreachable | DockerFailed | DockerRefused;
