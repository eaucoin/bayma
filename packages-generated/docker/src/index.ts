/**
 * Docker's Engine API, of version 1.44: what bayma uses of it, as Docker describes it. Written by
 * bun run generate from description.json, and not by hand.
 */
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import type { SchemaError } from "effect/Schema"
import * as Schema from "effect/Schema"
import type * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"

export type ContainerSummary = { readonly "State": string } & { readonly [x: string]: Schema.Json }

export const ContainerSummary = Schema.StructWithRest(Schema.Struct({ "State": Schema.String.annotate({ "description": "The state of this container (e.g. `Exited`)" }) }), [Schema.Record(Schema.String, Schema.Json.annotate({ "expected": "JSON value" }))]).annotate({ "identifier": "ContainerSummary" })

export type ErrorResponse = { readonly "message": string } & { readonly [x: string]: Schema.Json }

export const ErrorResponse = Schema.StructWithRest(Schema.Struct({ "message": Schema.String.annotate({ "description": "The error message." }) }), [Schema.Record(Schema.String, Schema.Json.annotate({ "expected": "JSON value" }))]).annotate({ "identifier": "ErrorResponse" })

export type HostConfig = { readonly "AutoRemove": boolean, readonly "Binds": globalThis.ReadonlyArray<string>, readonly "CapAdd": globalThis.ReadonlyArray<string>, readonly "NetworkMode": string, readonly "SecurityOpt": globalThis.ReadonlyArray<string> } & { readonly [x: string]: Schema.Json }

export const HostConfig = Schema.StructWithRest(Schema.Struct({ "AutoRemove": Schema.Boolean.annotate({ "description": "Automatically remove the container when the container's process\nexits. This has no effect if `RestartPolicy` is set.\n" }), "Binds": Schema.Array(Schema.String).annotate({ "description": "A list of volume bindings for this container. Each volume binding\nis a string in one of these forms:\n\n- `host-src:container-dest[:options]` to bind-mount a host path\n  into the container. Both `host-src`, and `container-dest` must\n  be an _absolute_ path.\n- `volume-name:container-dest[:options]` to bind-mount a volume\n  managed by a volume driver into the container. `container-dest`\n  must be an _absolute_ path.\n\n`options` is an optional, comma-delimited list of:\n\n- `nocopy` disables automatic copying of data from the container\n  path to the volume. The `nocopy` flag only applies to named volumes.\n- `[ro|rw]` mounts a volume read-only or read-write, respectively.\n  If omitted or set to `rw`, volumes are mounted read-write.\n- `[z|Z]` applies SELinux labels to allow or deny multiple containers\n  to read and write to the same volume.\n    - `z`: a _shared_ content label is applied to the content. This\n      label indicates that multiple containers can share the volume\n      content, for both reading and writing.\n    - `Z`: a _private unshared_ label is applied to the content.\n      This label indicates that only the current container can use\n      a private volume. Labeling systems such as SELinux require\n      proper labels to be placed on volume content that is mounted\n      into a container. Without a label, the security system can\n      prevent a container's processes from using the content. By\n      default, the labels set by the host operating system are not\n      modified.\n- `[[r]shared|[r]slave|[r]private]` specifies mount\n  [propagation behavior](https://www.kernel.org/doc/Documentation/filesystems/sharedsubtree.txt).\n  This only applies to bind-mounted volumes, not internal volumes\n  or named volumes. Mount propagation requires the source mount\n  point (the location where the source directory is mounted in the\n  host operating system) to have the correct propagation properties.\n  For shared volumes, the source mount point must be set to `shared`.\n  For slave volumes, the mount must be set to either `shared` or\n  `slave`.\n" }), "CapAdd": Schema.Array(Schema.String).annotate({ "description": "A list of kernel capabilities to add to the container. Conflicts\nwith option 'Capabilities'.\n" }), "NetworkMode": Schema.String.annotate({ "description": "Network mode to use for this container. Supported standard values\nare: `bridge`, `host`, `none`, and `container:<name|id>`. Any\nother value is taken as a custom network's name to which this\ncontainer should connect to.\n" }), "SecurityOpt": Schema.Array(Schema.String).annotate({ "description": "A list of string values to customize labels for MLS systems, such\nas SELinux.\n" }) }), [Schema.Record(Schema.String, Schema.Json.annotate({ "expected": "JSON value" }))]).annotate({ "description": "Container configuration that depends on the host we are running on", "identifier": "HostConfig" })

export type ContainerCreateResponse = { readonly "Id": string } & { readonly [x: string]: Schema.Json }

export const ContainerCreateResponse = Schema.StructWithRest(Schema.Struct({ "Id": Schema.String.annotate({ "description": "The ID of the created container" }) }), [Schema.Record(Schema.String, Schema.Json.annotate({ "expected": "JSON value" }))]).annotate({ "identifier": "ContainerCreateResponse" })

export type ContainerWaitExitError = { readonly "Message"?: string | null } & { readonly [x: string]: Schema.Json }

export const ContainerWaitExitError = Schema.StructWithRest(Schema.Struct({ "Message": Schema.optionalKey(Schema.Union([Schema.String, Schema.Null]).annotate({ "description": "Details of an error" })) }), [Schema.Record(Schema.String, Schema.Json.annotate({ "expected": "JSON value" }))]).annotate({ "identifier": "ContainerWaitExitError" })

export type ContainerWaitResponse = { readonly "Error"?: ContainerWaitExitError | null, readonly "StatusCode": number } & { readonly [x: string]: Schema.Json }

export const ContainerWaitResponse = Schema.StructWithRest(Schema.Struct({ "Error": Schema.optionalKey(Schema.Union([ContainerWaitExitError, Schema.Null])), "StatusCode": Schema.Number.annotate({ "description": "Exit code of the container", "format": "int64" }).check(Schema.isInt().annotate({ "expected": "an integer" })) }), [Schema.Record(Schema.String, Schema.Json.annotate({ "expected": "JSON value" }))]).annotate({ "identifier": "ContainerWaitResponse" })

export type ImageSummary = { readonly "RepoDigests": globalThis.ReadonlyArray<string> | null } & { readonly [x: string]: Schema.Json }

export const ImageSummary = Schema.StructWithRest(Schema.Struct({ "RepoDigests": Schema.Union([Schema.Array(Schema.String), Schema.Null]).annotate({ "description": "List of content-addressable digests of locally available image manifests\nthat the image is referenced from. Multiple manifests can refer to the\nsame image.\n\nThese digests are usually only available if the image was either pulled\nfrom a registry, or if the image was pushed to a registry, which is when\nthe manifest is generated and its digest calculated.\n" }) }), [Schema.Record(Schema.String, Schema.Json.annotate({ "expected": "JSON value" }))]).annotate({ "identifier": "ImageSummary" })

export type ImageInspect = { readonly "Id": string } & { readonly [x: string]: Schema.Json }

export const ImageInspect = Schema.StructWithRest(Schema.Struct({ "Id": Schema.String.annotate({ "description": "ID is the content-addressable ID of an image.\n\nThis identifier is a content-addressable digest calculated from the\nimage's configuration (which includes the digests of layers used by\nthe image).\n\nNote that this digest differs from the `RepoDigests` below, which\nholds digests of image manifests that reference the image.\n" }) }), [Schema.Record(Schema.String, Schema.Json.annotate({ "expected": "JSON value" }))]).annotate({ "identifier": "ImageInspect" })

export type ImageDeleteResponseItem = { readonly [x: string]: Schema.Json }

export const ImageDeleteResponseItem = Schema.Record(Schema.String, Schema.Json.annotate({ "expected": "JSON value" })).annotate({ "identifier": "ImageDeleteResponseItem" })

export type SystemVersion = { readonly "Version": string } & { readonly [x: string]: Schema.Json }

export const SystemVersion = Schema.StructWithRest(Schema.Struct({ "Version": Schema.String.annotate({ "description": "The version of the daemon" }) }), [Schema.Record(Schema.String, Schema.Json.annotate({ "expected": "JSON value" }))]).annotate({ "identifier": "SystemVersion" })

export type ContainerListParams = { readonly "all"?: boolean, readonly "limit"?: number, readonly "size"?: boolean, readonly "filters"?: string }

export const ContainerListParams = Schema.Struct({ "all": Schema.optionalKey(Schema.Boolean.annotate({ "default": false })), "limit": Schema.optionalKey(Schema.Int), "size": Schema.optionalKey(Schema.Boolean.annotate({ "default": false })), "filters": Schema.optionalKey(Schema.String) })

export type ContainerList200 = globalThis.ReadonlyArray<ContainerSummary>

export const ContainerList200 = Schema.Array(ContainerSummary)

export type ContainerList400 = ErrorResponse

export const ContainerList400 = ErrorResponse

export type ContainerList500 = ErrorResponse

export const ContainerList500 = ErrorResponse

export type ContainerCreateParams = { readonly "name"?: string, readonly "platform"?: string }

export const ContainerCreateParams = Schema.Struct({ "name": Schema.optionalKey(Schema.String.check(Schema.isPattern(new globalThis.RegExp("^\\/?[a-zA-Z0-9][a-zA-Z0-9_.-]+$", "u")).annotate({ "expected": "a string matching the RegExp ^\\/?[a-zA-Z0-9][a-zA-Z0-9_.-]+$" }))), "platform": Schema.optionalKey(Schema.String.annotate({ "default": "" })) })

export type ContainerCreateRequestJson = { readonly "AttachStderr": boolean, readonly "AttachStdin": boolean, readonly "AttachStdout": boolean, readonly "Cmd": globalThis.ReadonlyArray<string>, readonly "Env": globalThis.ReadonlyArray<string>, readonly "Image": string, readonly "OpenStdin": boolean, readonly "StdinOnce": boolean, readonly "Tty": boolean, readonly "User": string, readonly "WorkingDir": string, readonly "HostConfig": HostConfig } & { readonly [x: string]: Schema.Json }

export const ContainerCreateRequestJson = Schema.StructWithRest(Schema.Struct({ "AttachStderr": Schema.Boolean.annotate({ "description": "Whether to attach to `stderr`.", "default": true }), "AttachStdin": Schema.Boolean.annotate({ "description": "Whether to attach to `stdin`.", "default": false }), "AttachStdout": Schema.Boolean.annotate({ "description": "Whether to attach to `stdout`.", "default": true }), "Cmd": Schema.Array(Schema.String).annotate({ "description": "Command to run specified as a string or an array of strings.\n" }), "Env": Schema.Array(Schema.String).annotate({ "description": "A list of environment variables to set inside the container in the\nform `[\"VAR=value\", ...]`. A variable without `=` is removed from the\nenvironment, rather than to have an empty value.\n" }), "Image": Schema.String.annotate({ "description": "The name (or reference) of the image to use when creating the container,\nor which was used when the container was created.\n" }), "OpenStdin": Schema.Boolean.annotate({ "description": "Open `stdin`", "default": false }), "StdinOnce": Schema.Boolean.annotate({ "description": "Close `stdin` after one attached client disconnects", "default": false }), "Tty": Schema.Boolean.annotate({ "description": "Attach standard streams to a TTY, including `stdin` if it is not closed.\n", "default": false }), "User": Schema.String.annotate({ "description": "The user that commands are run as inside the container." }), "WorkingDir": Schema.String.annotate({ "description": "The working directory for commands to run in." }), "HostConfig": HostConfig }), [Schema.Record(Schema.String, Schema.Json.annotate({ "expected": "JSON value" }))])

export type ContainerCreate201 = ContainerCreateResponse

export const ContainerCreate201 = ContainerCreateResponse

export type ContainerCreate400 = ErrorResponse

export const ContainerCreate400 = ErrorResponse

export type ContainerCreate404 = ErrorResponse

export const ContainerCreate404 = ErrorResponse

export type ContainerCreate409 = ErrorResponse

export const ContainerCreate409 = ErrorResponse

export type ContainerCreate500 = ErrorResponse

export const ContainerCreate500 = ErrorResponse

export type ContainerStartParams = { readonly "detachKeys"?: string }

export const ContainerStartParams = Schema.Struct({ "detachKeys": Schema.optionalKey(Schema.String) })

export type ContainerStartPathParams = { readonly "id": string }

export const ContainerStartPathParams = Schema.Struct({ "id": Schema.String })

export type ContainerStart404 = ErrorResponse

export const ContainerStart404 = ErrorResponse

export type ContainerStart500 = ErrorResponse

export const ContainerStart500 = ErrorResponse

export type ContainerKillParams = { readonly "signal"?: string }

export const ContainerKillParams = Schema.Struct({ "signal": Schema.optionalKey(Schema.String.annotate({ "default": "SIGKILL" })) })

export type ContainerKillPathParams = { readonly "id": string }

export const ContainerKillPathParams = Schema.Struct({ "id": Schema.String })

export type ContainerKill404 = ErrorResponse

export const ContainerKill404 = ErrorResponse

export type ContainerKill409 = ErrorResponse

export const ContainerKill409 = ErrorResponse

export type ContainerKill500 = ErrorResponse

export const ContainerKill500 = ErrorResponse

export type ContainerWaitParams = { readonly "condition"?: "not-running" | "next-exit" | "removed" }

export const ContainerWaitParams = Schema.Struct({ "condition": Schema.optionalKey(Schema.Literals(["not-running", "next-exit", "removed"]).annotate({ "default": "not-running" })) })

export type ContainerWaitPathParams = { readonly "id": string }

export const ContainerWaitPathParams = Schema.Struct({ "id": Schema.String })

export type ContainerWait200 = ContainerWaitResponse

export const ContainerWait200 = ContainerWaitResponse

export type ContainerWait400 = ErrorResponse

export const ContainerWait400 = ErrorResponse

export type ContainerWait404 = ErrorResponse

export const ContainerWait404 = ErrorResponse

export type ContainerWait500 = ErrorResponse

export const ContainerWait500 = ErrorResponse

export type ContainerDeleteParams = { readonly "v"?: boolean, readonly "force"?: boolean, readonly "link"?: boolean }

export const ContainerDeleteParams = Schema.Struct({ "v": Schema.optionalKey(Schema.Boolean.annotate({ "default": false })), "force": Schema.optionalKey(Schema.Boolean.annotate({ "default": false })), "link": Schema.optionalKey(Schema.Boolean.annotate({ "default": false })) })

export type ContainerDeletePathParams = { readonly "id": string }

export const ContainerDeletePathParams = Schema.Struct({ "id": Schema.String })

export type ContainerDelete400 = ErrorResponse

export const ContainerDelete400 = ErrorResponse

export type ContainerDelete404 = ErrorResponse

export const ContainerDelete404 = ErrorResponse

export type ContainerDelete409 = ErrorResponse

export const ContainerDelete409 = ErrorResponse

export type ContainerDelete500 = ErrorResponse

export const ContainerDelete500 = ErrorResponse

export type ImageListParams = { readonly "all"?: boolean, readonly "filters"?: string, readonly "shared-size"?: boolean, readonly "digests"?: boolean }

export const ImageListParams = Schema.Struct({ "all": Schema.optionalKey(Schema.Boolean.annotate({ "default": false })), "filters": Schema.optionalKey(Schema.String), "shared-size": Schema.optionalKey(Schema.Boolean.annotate({ "default": false })), "digests": Schema.optionalKey(Schema.Boolean.annotate({ "default": false })) })

export type ImageList200 = globalThis.ReadonlyArray<ImageSummary>

export const ImageList200 = Schema.Array(ImageSummary)

export type ImageList500 = ErrorResponse

export const ImageList500 = ErrorResponse

export type ImageCreateParams = { readonly "fromImage"?: string, readonly "fromSrc"?: string, readonly "repo"?: string, readonly "tag"?: string, readonly "message"?: string, readonly "X-Registry-Auth"?: string, readonly "changes"?: globalThis.ReadonlyArray<string>, readonly "platform"?: string }

export const ImageCreateParams = Schema.Struct({ "fromImage": Schema.optionalKey(Schema.String), "fromSrc": Schema.optionalKey(Schema.String), "repo": Schema.optionalKey(Schema.String), "tag": Schema.optionalKey(Schema.String), "message": Schema.optionalKey(Schema.String), "X-Registry-Auth": Schema.optionalKey(Schema.String), "changes": Schema.optionalKey(Schema.Array(Schema.String)), "platform": Schema.optionalKey(Schema.String.annotate({ "default": "" })) })

export type ImageCreate404 = ErrorResponse

export const ImageCreate404 = ErrorResponse

export type ImageCreate500 = ErrorResponse

export const ImageCreate500 = ErrorResponse

export type ImageInspectPathParams = { readonly "name": string }

export const ImageInspectPathParams = Schema.Struct({ "name": Schema.String })

export type ImageInspect200 = ImageInspect

export const ImageInspect200 = ImageInspect

export type ImageInspect404 = ErrorResponse

export const ImageInspect404 = ErrorResponse

export type ImageInspect500 = ErrorResponse

export const ImageInspect500 = ErrorResponse

export type ImageDeleteParams = { readonly "force"?: boolean, readonly "noprune"?: boolean }

export const ImageDeleteParams = Schema.Struct({ "force": Schema.optionalKey(Schema.Boolean.annotate({ "default": false })), "noprune": Schema.optionalKey(Schema.Boolean.annotate({ "default": false })) })

export type ImageDeletePathParams = { readonly "name": string }

export const ImageDeletePathParams = Schema.Struct({ "name": Schema.String })

export type ImageDelete200 = globalThis.ReadonlyArray<ImageDeleteResponseItem>

export const ImageDelete200 = Schema.Array(ImageDeleteResponseItem)

export type ImageDelete404 = ErrorResponse

export const ImageDelete404 = ErrorResponse

export type ImageDelete409 = ErrorResponse

export const ImageDelete409 = ErrorResponse

export type ImageDelete500 = ErrorResponse

export const ImageDelete500 = ErrorResponse

export type SystemVersion200 = SystemVersion

export const SystemVersion200 = SystemVersion

export type SystemVersion500 = ErrorResponse

export const SystemVersion500 = ErrorResponse

export interface OperationConfig {
  /**
   * Whether or not the response should be included in the value returned from
   * an operation.
   *
   * If set to `true`, a tuple of `[A, HttpClientResponse]` will be returned,
   * where `A` is the success type of the operation.
   *
   * If set to `false`, only the success type of the operation will be returned.
   */
  readonly includeResponse?: boolean | undefined
}

/**
 * A utility type which optionally includes the response in the return result
 * of an operation based upon the value of the `includeResponse` configuration
 * option.
 */
export type WithOptionalResponse<A, Config extends OperationConfig | undefined> = Config extends {
  readonly includeResponse: true
} ? [A, HttpClientResponse.HttpClientResponse]
  : Config extends { readonly includeResponse?: false | undefined } | undefined ? A
  : A | [A, HttpClientResponse.HttpClientResponse]

export const make = <E, R>(
  httpClient: HttpClient.HttpClient.With<E, R>,
  options: {
    readonly transformClient?: ((client: HttpClient.HttpClient.With<E, R>) => Effect.Effect<HttpClient.HttpClient.With<E, R>>) | undefined
  } = {}
): DockerApi<E, R> => {
  const unexpectedStatus = (response: HttpClientResponse.HttpClientResponse) =>
    Effect.flatMap(
      Effect.orElseSucceed(response.json, () => "Unexpected status code"),
      (description) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.StatusCodeError({
              request: response.request,
              response,
              description: typeof description === "string" ? description : JSON.stringify(description),
            }),
          }),
        ),
    )
  const withResponse = <Config extends OperationConfig>(config: Config | undefined) => (
    f: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<any, any>,
  ): (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<any, any, R> => {
    const withOptionalResponse = (
      config?.includeResponse
        ? (response: HttpClientResponse.HttpClientResponse) => Effect.map(f(response), (a) => [a, response])
        : (response: HttpClientResponse.HttpClientResponse) => f(response)
    ) as any
    return options?.transformClient
      ? (request) =>
          Effect.flatMap(
            Effect.flatMap(options.transformClient!(httpClient), (client) => client.execute(request)),
            withOptionalResponse
          )
      : (request) => Effect.flatMap(httpClient.execute(request), withOptionalResponse)
  }
  const __joinComma = (value: unknown) => Array.isArray(value) && value.length > 0 ? value.join(",") : value
  const __encodePathParam = (
    name: string,
    value: unknown,
    style: "simple" | "label" | "matrix",
    explode: boolean,
  ): string => {
    const encode = (value: unknown): string => {
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
        throw new TypeError("Path parameters must be scalars or arrays of scalars")
      }
      return encodeURIComponent(String(value)).replace(/[!'()*]/g, (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase())
    }
    const values = Array.isArray(value) ? value.map(encode) : [encode(value)]
    if (values.length === 0) throw new TypeError("Path parameter arrays must be non-empty")
    switch (style) {
      case "simple": {
        const result = values.join(",")
        if (result === "") throw new TypeError("Path parameters must be non-empty")
        return result
      }
      case "label": return "." + values.join(explode ? "." : ",")
      case "matrix": {
        const prefix = ";" + encode(name)
        return explode
          ? values.map((value) => prefix + (value === "" ? "" : "=" + value)).join("")
          : prefix + "=" + values.join(",")
      }
    }
  }
  const __makePathRequest = (
    method: (url: string) => HttpClientRequest.HttpClientRequest,
    parameters: ReadonlyArray<unknown>,
    getPath: () => string,
  ) => Effect.suspend(() => {
    const fail = (description: string, cause?: unknown) => Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.InvalidUrlError({
          request: method(""),
          cause,
          description,
        }),
      }),
    )
    if (parameters.some((value) => typeof value === "string" && (value === "" || /^(?:\.|%2e){1,2}$/i.test(value)))) {
      return fail("Path parameters must be non-empty and cannot be dot segments")
    }
    let path: string
    try {
      path = getPath()
    } catch (cause) {
      return fail("Failed to encode path parameter", cause)
    }
    if (path.split("/").some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment))) {
      return fail("Request paths cannot contain dot segments")
    }
    return Effect.succeed(method(path))
  })
  const decodeSuccess =
    <Schema extends Schema.Constraint>(schema: Schema) =>
    (response: HttpClientResponse.HttpClientResponse) =>
      HttpClientResponse.schemaBodyJson(schema)(response)
  const decodeError =
    <const Tag extends string, Schema extends Schema.Constraint>(tag: Tag, schema: Schema) =>
    (response: HttpClientResponse.HttpClientResponse) =>
      Effect.flatMap(
        HttpClientResponse.schemaBodyJson(schema)(response),
        (cause) => Effect.fail(DockerApiError(tag, cause, response)),
      )
  return {
    httpClient,
    "ContainerList": (options: Parameters<DockerApi["ContainerList"]>[0]) => HttpClientRequest.get("/containers/json").pipe(
      HttpClientRequest.setUrlParams({ "all": options?.params?.["all"] as any, "limit": options?.params?.["limit"] as any, "size": options?.params?.["size"] as any, "filters": options?.params?.["filters"] as any }),
      withResponse(options?.config)(HttpClientResponse.matchStatus({
      "2xx": decodeSuccess(ContainerList200),
      "400": decodeError("ContainerList400", ContainerList400),
      "500": decodeError("ContainerList500", ContainerList500),
      orElse: unexpectedStatus
    }))
    ),
    "ContainerCreate": (options: Parameters<DockerApi["ContainerCreate"]>[0]) => HttpClientRequest.post("/containers/create").pipe(
      HttpClientRequest.setUrlParams({ "name": options.params?.["name"] as any, "platform": options.params?.["platform"] as any }),
      HttpClientRequest.bodyJsonUnsafe(options.payload),
      withResponse(options.config)(HttpClientResponse.matchStatus({
      "2xx": decodeSuccess(ContainerCreate201),
      "400": decodeError("ContainerCreate400", ContainerCreate400),
      "404": decodeError("ContainerCreate404", ContainerCreate404),
      "409": decodeError("ContainerCreate409", ContainerCreate409),
      "500": decodeError("ContainerCreate500", ContainerCreate500),
      orElse: unexpectedStatus
    }))
    ),
    "ContainerStart": (id, options: Parameters<DockerApi["ContainerStart"]>[1]) => __makePathRequest(HttpClientRequest.post, [id], () => "/containers/" + __encodePathParam("id", id, "simple", false) + "/start").pipe(
    Effect.flatMap((request) => request.pipe(
      HttpClientRequest.setUrlParams({ "detachKeys": options?.params?.["detachKeys"] as any }),
      withResponse(options?.config)(HttpClientResponse.matchStatus({
      "404": decodeError("ContainerStart404", ContainerStart404),
      "500": decodeError("ContainerStart500", ContainerStart500),
      "204": () => Effect.void,
      "304": () => Effect.void,
      orElse: unexpectedStatus
    }))
    ))
  ),
    "ContainerKill": (id, options: Parameters<DockerApi["ContainerKill"]>[1]) => __makePathRequest(HttpClientRequest.post, [id], () => "/containers/" + __encodePathParam("id", id, "simple", false) + "/kill").pipe(
    Effect.flatMap((request) => request.pipe(
      HttpClientRequest.setUrlParams({ "signal": options?.params?.["signal"] as any }),
      withResponse(options?.config)(HttpClientResponse.matchStatus({
      "404": decodeError("ContainerKill404", ContainerKill404),
      "409": decodeError("ContainerKill409", ContainerKill409),
      "500": decodeError("ContainerKill500", ContainerKill500),
      "204": () => Effect.void,
      orElse: unexpectedStatus
    }))
    ))
  ),
    "ContainerWait": (id, options: Parameters<DockerApi["ContainerWait"]>[1]) => __makePathRequest(HttpClientRequest.post, [id], () => "/containers/" + __encodePathParam("id", id, "simple", false) + "/wait").pipe(
    Effect.flatMap((request) => request.pipe(
      HttpClientRequest.setUrlParams({ "condition": options?.params?.["condition"] as any }),
      withResponse(options?.config)(HttpClientResponse.matchStatus({
      "2xx": decodeSuccess(ContainerWait200),
      "400": decodeError("ContainerWait400", ContainerWait400),
      "404": decodeError("ContainerWait404", ContainerWait404),
      "500": decodeError("ContainerWait500", ContainerWait500),
      orElse: unexpectedStatus
    }))
    ))
  ),
    "ContainerDelete": (id, options: Parameters<DockerApi["ContainerDelete"]>[1]) => __makePathRequest(HttpClientRequest.delete, [id], () => "/containers/" + __encodePathParam("id", id, "simple", false) + "").pipe(
    Effect.flatMap((request) => request.pipe(
      HttpClientRequest.setUrlParams({ "v": options?.params?.["v"] as any, "force": options?.params?.["force"] as any, "link": options?.params?.["link"] as any }),
      withResponse(options?.config)(HttpClientResponse.matchStatus({
      "400": decodeError("ContainerDelete400", ContainerDelete400),
      "404": decodeError("ContainerDelete404", ContainerDelete404),
      "409": decodeError("ContainerDelete409", ContainerDelete409),
      "500": decodeError("ContainerDelete500", ContainerDelete500),
      "204": () => Effect.void,
      orElse: unexpectedStatus
    }))
    ))
  ),
    "ImageList": (options: Parameters<DockerApi["ImageList"]>[0]) => HttpClientRequest.get("/images/json").pipe(
      HttpClientRequest.setUrlParams({ "all": options?.params?.["all"] as any, "filters": options?.params?.["filters"] as any, "shared-size": options?.params?.["shared-size"] as any, "digests": options?.params?.["digests"] as any }),
      withResponse(options?.config)(HttpClientResponse.matchStatus({
      "2xx": decodeSuccess(ImageList200),
      "500": decodeError("ImageList500", ImageList500),
      orElse: unexpectedStatus
    }))
    ),
    "ImageCreate": (options: Parameters<DockerApi["ImageCreate"]>[0]) => HttpClientRequest.post("/images/create").pipe(
      HttpClientRequest.setUrlParams({ "fromImage": options?.params?.["fromImage"] as any, "fromSrc": options?.params?.["fromSrc"] as any, "repo": options?.params?.["repo"] as any, "tag": options?.params?.["tag"] as any, "message": options?.params?.["message"] as any, "changes": __joinComma(options?.params?.["changes"]) as any, "platform": options?.params?.["platform"] as any }),
      HttpClientRequest.setHeaders({ "X-Registry-Auth": options?.params?.["X-Registry-Auth"] ?? undefined }),
      (request) => options?.payload === undefined ? request : HttpClientRequest.bodyUint8Array(request, options.payload, "application/octet-stream"),
      withResponse(options?.config)(HttpClientResponse.matchStatus({
      "404": decodeError("ImageCreate404", ImageCreate404),
      "500": decodeError("ImageCreate500", ImageCreate500),
      "200": () => Effect.void,
      orElse: unexpectedStatus
    }))
    ),
    "ImageInspect": (name, options: Parameters<DockerApi["ImageInspect"]>[1]) => __makePathRequest(HttpClientRequest.get, [name], () => "/images/" + __encodePathParam("name", name, "simple", false) + "/json").pipe(
    Effect.flatMap((request) => request.pipe(
      withResponse(options?.config)(HttpClientResponse.matchStatus({
      "2xx": decodeSuccess(ImageInspect200),
      "404": decodeError("ImageInspect404", ImageInspect404),
      "500": decodeError("ImageInspect500", ImageInspect500),
      orElse: unexpectedStatus
    }))
    ))
  ),
    "ImageDelete": (name, options: Parameters<DockerApi["ImageDelete"]>[1]) => __makePathRequest(HttpClientRequest.delete, [name], () => "/images/" + __encodePathParam("name", name, "simple", false) + "").pipe(
    Effect.flatMap((request) => request.pipe(
      HttpClientRequest.setUrlParams({ "force": options?.params?.["force"] as any, "noprune": options?.params?.["noprune"] as any }),
      withResponse(options?.config)(HttpClientResponse.matchStatus({
      "2xx": decodeSuccess(ImageDelete200),
      "404": decodeError("ImageDelete404", ImageDelete404),
      "409": decodeError("ImageDelete409", ImageDelete409),
      "500": decodeError("ImageDelete500", ImageDelete500),
      orElse: unexpectedStatus
    }))
    ))
  ),
    "SystemVersion": (options: Parameters<DockerApi["SystemVersion"]>[0]) => HttpClientRequest.get("/version").pipe(
      withResponse(options?.config)(HttpClientResponse.matchStatus({
      "2xx": decodeSuccess(SystemVersion200),
      "500": decodeError("SystemVersion500", SystemVersion500),
      orElse: unexpectedStatus
    }))
    )
  }
}

export interface DockerApi<E = HttpClientError.HttpClientError, R = never> {
  readonly httpClient: HttpClient.HttpClient.With<E, R>
  /**
* List containers
* 
* Returns a list of containers. For details on the format, see the
* [inspect endpoint](#operation/ContainerInspect).
* 
* Note that it uses a different, smaller representation of a container
* than inspecting a single container. For example, the list of linked
* containers is not propagated .
*/
readonly "ContainerList": {
    <Config extends OperationConfig | undefined = undefined>(options: { readonly params?: typeof ContainerListParams.Encoded | undefined; readonly config: Config }): Effect.Effect<WithOptionalResponse<ContainerList200, Config>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ContainerList400", ContainerList400> | DockerApiError<"ContainerList500", ContainerList500>, R>;
    <Config extends OperationConfig | undefined = undefined>(options: { readonly params?: typeof ContainerListParams.Encoded | undefined; readonly config?: Config | undefined } | undefined): Effect.Effect<WithOptionalResponse<ContainerList200, Config | undefined>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ContainerList400", ContainerList400> | DockerApiError<"ContainerList500", ContainerList500>, R>;
  }
  /**
* Create a container
*/
readonly "ContainerCreate": {
    <Config extends OperationConfig | undefined = undefined>(options: { readonly params?: typeof ContainerCreateParams.Encoded | undefined; readonly payload: typeof ContainerCreateRequestJson.Encoded; readonly config: Config }): Effect.Effect<WithOptionalResponse<ContainerCreate201, Config>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ContainerCreate400", ContainerCreate400> | DockerApiError<"ContainerCreate404", ContainerCreate404> | DockerApiError<"ContainerCreate409", ContainerCreate409> | DockerApiError<"ContainerCreate500", ContainerCreate500>, R>;
    <Config extends OperationConfig | undefined = undefined>(options: { readonly params?: typeof ContainerCreateParams.Encoded | undefined; readonly payload: typeof ContainerCreateRequestJson.Encoded; readonly config?: Config | undefined }): Effect.Effect<WithOptionalResponse<ContainerCreate201, Config | undefined>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ContainerCreate400", ContainerCreate400> | DockerApiError<"ContainerCreate404", ContainerCreate404> | DockerApiError<"ContainerCreate409", ContainerCreate409> | DockerApiError<"ContainerCreate500", ContainerCreate500>, R>;
  }
  /**
* Start a container
*/
readonly "ContainerStart": {
    <Config extends OperationConfig | undefined = undefined>(id: (typeof ContainerStartPathParams.Encoded)["id"], options: { readonly params?: typeof ContainerStartParams.Encoded | undefined; readonly config: Config }): Effect.Effect<WithOptionalResponse<void, Config>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ContainerStart404", ContainerStart404> | DockerApiError<"ContainerStart500", ContainerStart500>, R>;
    <Config extends OperationConfig | undefined = undefined>(id: (typeof ContainerStartPathParams.Encoded)["id"], options: { readonly params?: typeof ContainerStartParams.Encoded | undefined; readonly config?: Config | undefined } | undefined): Effect.Effect<WithOptionalResponse<void, Config | undefined>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ContainerStart404", ContainerStart404> | DockerApiError<"ContainerStart500", ContainerStart500>, R>;
  }
  /**
* Kill a container
* 
* Send a POSIX signal to a container, defaulting to killing to the
* container.
*/
readonly "ContainerKill": {
    <Config extends OperationConfig | undefined = undefined>(id: (typeof ContainerKillPathParams.Encoded)["id"], options: { readonly params?: typeof ContainerKillParams.Encoded | undefined; readonly config: Config }): Effect.Effect<WithOptionalResponse<void, Config>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ContainerKill404", ContainerKill404> | DockerApiError<"ContainerKill409", ContainerKill409> | DockerApiError<"ContainerKill500", ContainerKill500>, R>;
    <Config extends OperationConfig | undefined = undefined>(id: (typeof ContainerKillPathParams.Encoded)["id"], options: { readonly params?: typeof ContainerKillParams.Encoded | undefined; readonly config?: Config | undefined } | undefined): Effect.Effect<WithOptionalResponse<void, Config | undefined>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ContainerKill404", ContainerKill404> | DockerApiError<"ContainerKill409", ContainerKill409> | DockerApiError<"ContainerKill500", ContainerKill500>, R>;
  }
  /**
* Wait for a container
* 
* Block until a container stops, then returns the exit code.
*/
readonly "ContainerWait": {
    <Config extends OperationConfig | undefined = undefined>(id: (typeof ContainerWaitPathParams.Encoded)["id"], options: { readonly params?: typeof ContainerWaitParams.Encoded | undefined; readonly config: Config }): Effect.Effect<WithOptionalResponse<ContainerWait200, Config>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ContainerWait400", ContainerWait400> | DockerApiError<"ContainerWait404", ContainerWait404> | DockerApiError<"ContainerWait500", ContainerWait500>, R>;
    <Config extends OperationConfig | undefined = undefined>(id: (typeof ContainerWaitPathParams.Encoded)["id"], options: { readonly params?: typeof ContainerWaitParams.Encoded | undefined; readonly config?: Config | undefined } | undefined): Effect.Effect<WithOptionalResponse<ContainerWait200, Config | undefined>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ContainerWait400", ContainerWait400> | DockerApiError<"ContainerWait404", ContainerWait404> | DockerApiError<"ContainerWait500", ContainerWait500>, R>;
  }
  /**
* Remove a container
*/
readonly "ContainerDelete": {
    <Config extends OperationConfig | undefined = undefined>(id: (typeof ContainerDeletePathParams.Encoded)["id"], options: { readonly params?: typeof ContainerDeleteParams.Encoded | undefined; readonly config: Config }): Effect.Effect<WithOptionalResponse<void, Config>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ContainerDelete400", ContainerDelete400> | DockerApiError<"ContainerDelete404", ContainerDelete404> | DockerApiError<"ContainerDelete409", ContainerDelete409> | DockerApiError<"ContainerDelete500", ContainerDelete500>, R>;
    <Config extends OperationConfig | undefined = undefined>(id: (typeof ContainerDeletePathParams.Encoded)["id"], options: { readonly params?: typeof ContainerDeleteParams.Encoded | undefined; readonly config?: Config | undefined } | undefined): Effect.Effect<WithOptionalResponse<void, Config | undefined>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ContainerDelete400", ContainerDelete400> | DockerApiError<"ContainerDelete404", ContainerDelete404> | DockerApiError<"ContainerDelete409", ContainerDelete409> | DockerApiError<"ContainerDelete500", ContainerDelete500>, R>;
  }
  /**
* List Images
* 
* Returns a list of images on the server. Note that it uses a different, smaller representation of an image than inspecting a single image.
*/
readonly "ImageList": {
    <Config extends OperationConfig | undefined = undefined>(options: { readonly params?: typeof ImageListParams.Encoded | undefined; readonly config: Config }): Effect.Effect<WithOptionalResponse<ImageList200, Config>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ImageList500", ImageList500>, R>;
    <Config extends OperationConfig | undefined = undefined>(options: { readonly params?: typeof ImageListParams.Encoded | undefined; readonly config?: Config | undefined } | undefined): Effect.Effect<WithOptionalResponse<ImageList200, Config | undefined>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ImageList500", ImageList500>, R>;
  }
  /**
* Create an image
* 
* Pull or import an image.
*/
readonly "ImageCreate": {
    <Config extends OperationConfig | undefined = undefined>(options: { readonly params?: typeof ImageCreateParams.Encoded | undefined; readonly payload?: Uint8Array | undefined; readonly config: Config }): Effect.Effect<WithOptionalResponse<void, Config>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ImageCreate404", ImageCreate404> | DockerApiError<"ImageCreate500", ImageCreate500>, R>;
    <Config extends OperationConfig | undefined = undefined>(options: { readonly params?: typeof ImageCreateParams.Encoded | undefined; readonly payload?: Uint8Array | undefined; readonly config?: Config | undefined } | undefined): Effect.Effect<WithOptionalResponse<void, Config | undefined>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ImageCreate404", ImageCreate404> | DockerApiError<"ImageCreate500", ImageCreate500>, R>;
  }
  /**
* Inspect an image
* 
* Return low-level information about an image.
*/
readonly "ImageInspect": {
    <Config extends OperationConfig | undefined = undefined>(name: (typeof ImageInspectPathParams.Encoded)["name"], options: { readonly config: Config }): Effect.Effect<WithOptionalResponse<ImageInspect200, Config>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ImageInspect404", ImageInspect404> | DockerApiError<"ImageInspect500", ImageInspect500>, R>;
    <Config extends OperationConfig | undefined = undefined>(name: (typeof ImageInspectPathParams.Encoded)["name"], options: { readonly config?: Config | undefined } | undefined): Effect.Effect<WithOptionalResponse<ImageInspect200, Config | undefined>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ImageInspect404", ImageInspect404> | DockerApiError<"ImageInspect500", ImageInspect500>, R>;
  }
  /**
* Remove an image
* 
* Remove an image, along with any untagged parent images that were
* referenced by that image.
* 
* Images can't be removed if they have descendant images, are being
* used by a running container or are being used by a build.
*/
readonly "ImageDelete": {
    <Config extends OperationConfig | undefined = undefined>(name: (typeof ImageDeletePathParams.Encoded)["name"], options: { readonly params?: typeof ImageDeleteParams.Encoded | undefined; readonly config: Config }): Effect.Effect<WithOptionalResponse<ImageDelete200, Config>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ImageDelete404", ImageDelete404> | DockerApiError<"ImageDelete409", ImageDelete409> | DockerApiError<"ImageDelete500", ImageDelete500>, R>;
    <Config extends OperationConfig | undefined = undefined>(name: (typeof ImageDeletePathParams.Encoded)["name"], options: { readonly params?: typeof ImageDeleteParams.Encoded | undefined; readonly config?: Config | undefined } | undefined): Effect.Effect<WithOptionalResponse<ImageDelete200, Config | undefined>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"ImageDelete404", ImageDelete404> | DockerApiError<"ImageDelete409", ImageDelete409> | DockerApiError<"ImageDelete500", ImageDelete500>, R>;
  }
  /**
* Get version
* 
* Returns the version of Docker that is running and various information about the system that Docker is running on.
*/
readonly "SystemVersion": {
    <Config extends OperationConfig | undefined = undefined>(options: { readonly config: Config }): Effect.Effect<WithOptionalResponse<SystemVersion200, Config>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"SystemVersion500", SystemVersion500>, R>;
    <Config extends OperationConfig | undefined = undefined>(options: { readonly config?: Config | undefined } | undefined): Effect.Effect<WithOptionalResponse<SystemVersion200, Config | undefined>, E | HttpClientError.HttpClientError | SchemaError | DockerApiError<"SystemVersion500", SystemVersion500>, R>;
  }
}

export interface DockerApiError<Tag extends string, E> {
  readonly _tag: Tag
  readonly request: HttpClientRequest.HttpClientRequest
  readonly response: HttpClientResponse.HttpClientResponse
  readonly cause: E
}

class DockerApiErrorImpl extends Data.Error<{
  _tag: string
  cause: any
  request: HttpClientRequest.HttpClientRequest
  response: HttpClientResponse.HttpClientResponse
}> {}

export const DockerApiError = <Tag extends string, E>(
  tag: Tag,
  cause: E,
  response: HttpClientResponse.HttpClientResponse,
): DockerApiError<Tag, E> =>
  new DockerApiErrorImpl({
    _tag: tag,
    cause,
    response,
    request: response.request,
  }) as any
