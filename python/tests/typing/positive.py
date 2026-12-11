"""Consumer of the public delivery and release annotations."""
from typing import assert_type

from acclimate import (
    Acclimate,
    AcclimateClient,
    AsyncAcclimate,
    AsyncAcclimateClient,
    AsyncDelivery,
    AsyncJob,
    AsyncPreparedDelivery,
    Job,
    ApiError,
    TransportError,
    TransportErrorCode,
    Delivery,
    DeliveryError,
    DeliveryErrorCode,
    CompatibilityIssue,
    compatibility_issues,
    assert_compatible,
    file_kind_for_path,
    verify_payload_bytes,
    payload_digest,
    PreparedFiles,
    PreparedDelivery,
    prepare_files,
    resolve_and_cache,
    validate_payload,
    telemetry_attributes,
    DeliveryReporter,
    BoundDeliveryReporter,
    DeliveryReceipt,
    DeliveryReceiptRequest,
    FileKind,
    CompatibilityTarget,
    BundleFile,
    BundlePayload,
    CreateBundleRequest,
    Bundle,
    VersionMetadata,
    ChannelResolution,
    CreateVersionRequest,
    CreateReleaseRequest,
    LearningEvaluationStatus,
    LearningLoop,
    LearningLoopStatus,
    LearningRound,
    LearningTask,
    LearningTrial,
    Release,
    ReleasePage,
    VerifiedVersion,
    VerifiedVersionConnection,
    ConnectionLatestObservation,
    ConnectionObservation,
    ConnectionObservationPage,
    OperationCommitted,
    OperationNotObserved,
    OperationClosed,
    Operation,
    Page,
    Workspace,
    Channel,
    BundleSetup,
    BundleSetupRequest,
    Connection,
)
from acclimate.integrations import claude, langchain, openai_agents, pydantic_ai


def release(client: AcclimateClient, request: CreateReleaseRequest) -> None:
    assert_type(client.create_release("p", "b", "stable", request, "key"), Release)


def delivery(
    client: AcclimateClient,
    api_error: ApiError,
    transport_error: TransportError,
    delivery_error: DeliveryError,
) -> None:
    with client.prepare("p", "b", channel="stable") as job:
        assert_type(job, PreparedDelivery)
        assert_type(job.version, VerifiedVersion)
        assert_type(job.version["version"], VersionMetadata)
        assert_type(job.instructions, str)
        assert_type(job.report_started(), DeliveryReceiptRequest | None)
    with client.prepare("p", "b", channel="stable", materialize=False) as light:
        assert_type(light, Delivery)
        assert_type(light.version, VerifiedVersion)
        assert_type(light.system_prompt, str)
        assert_type(light.report_started(), DeliveryReceiptRequest | None)
        assert_type(telemetry_attributes(light), dict[str, str | bool])
    assert_type(api_error.status, int)
    assert_type(transport_error.code, TransportErrorCode)
    assert_type(delivery_error.code, DeliveryErrorCode)
    assert_type(delivery_error.issues, list[CompatibilityIssue] | None)
    version = resolve_and_cache(client, "workspace", "bundle", channel="stable", cache_dir="/private/cache")
    assert_type(version, VerifiedVersion)
    assert_type(version["payload"], BundlePayload)
    assert_type(prepare_files(version, "/private/workspace"), PreparedFiles)
    validate_payload(version["payload"])
    assert_type(file_kind_for_path("skills/triage/SKILL.md"), FileKind)
    assert_type(verify_payload_bytes(b"{}", "sha256:0"), BundlePayload)
    assert_type(payload_digest(version["payload"]), str)
    assert_type(compatibility_issues(version["payload"], "claude"), list[CompatibilityIssue])
    assert_compatible(version["payload"], "codex")
    stale = resolve_and_cache(client, "workspace", "bundle", version_id="v1", cache_dir="/private/cache",
                              offline={"pinned_version_id": "v1"})
    assert_type(stale["stale"], bool)
    connection = version.get("connection")
    if connection is not None:
        assert_type(connection, VerifiedVersionConnection)
        assert_type(connection["workspaceId"], str)
        assert_type(connection["connectionId"], str)
    pinned = client.prepare("p", "b", version_id="v", offline={"pinned_version_id": "v"})
    pinned.cleanup()
    assert_type(api_error.request_id, str)
    reporter = DeliveryReporter(client, "p", "a7100000-0000-4000-8000-000000000001")
    bound = reporter.bind("b", version, "cache")
    assert_type(bound, BoundDeliveryReporter)
    assert_type(bound.report_started_once(), DeliveryReceiptRequest | None)


def listings(client: AcclimateClient, setup: BundleSetupRequest) -> None:
    workspaces = client.list_workspaces(limit=10)
    assert_type(workspaces, Page[Workspace])
    assert_type(workspaces["nextCursor"], str | None)
    assert_type(client.list_channels("p", "b")["items"], list[Channel])
    assert_type(client.list_connections("p")["items"], list[Connection])
    assert_type(client.create_bundle_setup("p", setup, "key"), BundleSetup)
    assert_type(client.close_operation("p", "op-1"), Operation)


def learning(client: AcclimateClient) -> None:
    job = Acclimate.from_env().job("support", channel="stable")
    assert_type(job, Job)
    assert_type(job.version, VerifiedVersion)
    assert_type(job.report_started(), DeliveryReceiptRequest | None)
    assert_type(job.prepare(), PreparedDelivery)
    with langchain.prepare(job) as prepared_job:
        assert_type(prepared_job, langchain.PreparedLangChainVersion)
        assert_type(prepared_job.report_started(), DeliveryReceiptRequest | None)
    assert_type(claude.prepare(job), claude.PreparedClaudeVersion)
    loop = client.get_learning_loop("p", "b")
    assert_type(loop, LearningLoop)
    assert_type(loop["status"], LearningLoopStatus)
    round_detail = client.get_learning_round("p", "b", "r1")
    assert_type(round_detail, LearningRound)
    trial = client.get_learning_trial("p", "b", "t1")
    assert_type(trial, LearningTrial)


async def async_usage(
    async_client: AsyncAcclimateClient,
    version_req: CreateVersionRequest,
    release_req: CreateReleaseRequest,
) -> None:
    assert_type(async_client.scope, str)
    async with await async_client.prepare("p", "b", channel="stable") as async_prepared:
        assert_type(async_prepared, AsyncPreparedDelivery)
        assert_type(async_prepared.files, list[dict[str, str]])
        assert_type(async_prepared.skill_files, list[dict[str, str]])
        assert_type(async_prepared.report_started(), DeliveryReceiptRequest | None)
        assert_type(telemetry_attributes(async_prepared), dict[str, str | bool])
    async with await async_client.prepare("p", "b", channel="stable", materialize=False) as async_light:
        assert_type(async_light, AsyncDelivery)
        assert_type(telemetry_attributes(async_light), dict[str, str | bool])
    assert_type(await async_client.create_version("p", "b", version_req, "k1"), VersionMetadata)
    assert_type(await async_client.create_release("p", "b", "stable", release_req, "k2"), Release)
    assert_type(await async_client.start_learning_loop("p", "b", key="k3"), LearningLoop)
    assert_type(await async_client.close_operation("p", "op-1"), Operation)
    assert_type(
        await async_client.report_delivery_receipt(
            "p",
            "c1",
            {
                "eventId": "e1",
                "connectionId": "c1",
                "workspaceId": "p",
                "bundleId": "b",
                "versionId": "v",
                "digest": "sha256:0",
                "stage": "started",
                "occurredAt": "2026-01-01T00:00:00Z",
                "source": "cache",
            },
        ),
        DeliveryReceipt,
    )
    async_sdk = AsyncAcclimate("https://service.example", "w", "tok")
    async_job = await async_sdk.job("support")
    assert_type(async_job, AsyncJob)
    assert_type(async_job.report_started(), DeliveryReceiptRequest | None)
    assert_type(await async_job.prepare(), AsyncPreparedDelivery)
    async with pydantic_ai.prepare(async_job) as prepared_async_job:
        assert_type(prepared_async_job, pydantic_ai.PreparedPydanticAiVersion)
    assert_type(openai_agents.prepare(async_job), openai_agents.PreparedOpenAiAgentsVersion)
