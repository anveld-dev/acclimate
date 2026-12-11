"""Client parity with the TypeScript SDK, public namespace hygiene and the interpreter guard."""

import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from typing import Literal, get_args, get_origin, is_typeddict
import unittest

try:
    from _fake_service import FakeHttpServer
except ImportError:
    from tests._fake_service import FakeHttpServer
import acclimate
from acclimate import AcclimateClient, ApiError, resolve_and_cache, types
from acclimate._python_version import require_supported_python

ROOT = Path(__file__).resolve().parents[2]
TS_CLIENT = ROOT / "packages" / "sdk" / "src" / "client.ts"
FIXTURES = ROOT / "contracts" / "fixtures"


def snake(name: str) -> str:
    return re.sub(r"(?<!^)(?=[A-Z])", "_", name).lower()


def typescript_client_methods() -> set[str]:
    source = TS_CLIENT.read_text()
    body = source[source.index("export class AcclimateClient") :]
    return {
        snake(match)
        for match in re.findall(r"^  (?:async )?([a-z][A-Za-z]*)\(", body, flags=re.M)
        if match != "constructor"
    }


class Recorder:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []
        self.response: dict[str, object] = {}

    def handle(self, method: str, raw_path: str, headers: dict[str, str], body: bytes):
        media = headers.get("content-type", "").split(";", 1)[0].strip().lower() or None
        self.calls.append({
            "method": method,
            "path": raw_path,
            "key": headers.get("idempotency-key"),
            "connection": headers.get("x-acclimate-connection-id"),
            "body": json.loads(body) if body and media == "application/json" else body or None,
            "media": media,
            "session": headers.get("x-acclimate-session"),
        })
        return 200, self.response


class ParityTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.recorder = Recorder()
        cls.server = FakeHttpServer(cls.recorder.handle)
        cls.url = cls.server.url

    @classmethod
    def tearDownClass(cls):
        cls.server.close()

    def setUp(self):
        self.recorder.calls = []
        self.recorder.response = {"items": [], "nextCursor": None}
        self.client = AcclimateClient(self.url, "token", "scope")

    def last(self):
        return self.recorder.calls[-1]

    def test_scope_defaults_to_the_connection_id(self):
        connection = "A7100000-0000-4000-8000-000000000001"
        self.assertEqual(AcclimateClient(self.url, "token", connection_id=connection).scope, connection.lower())
        self.assertEqual(AcclimateClient(self.url, "token", "app", connection_id=connection).scope, "app")
        with self.assertRaises(acclimate.UsageError) as raised:
            AcclimateClient(self.url, "token")
        self.assertEqual(raised.exception.field, "scope")

    def test_every_typescript_client_method_has_a_python_counterpart(self):
        missing = sorted(
            name for name in typescript_client_methods()
            if not callable(getattr(AcclimateClient, name, None))
        )
        self.assertEqual(missing, [], "Add these methods to AcclimateClient")

    def test_task_changes_and_imports_preserve_wire_shapes(self):
        client = AcclimateClient(self.url, "token", "scope", session_token="session")
        prefix = "/v1/workspaces/w/bundles/b/learning"
        client.list_learning_tasks("w", "b", split="evolve", flagged=False)
        self.assertEqual(self.last()["path"], prefix + "/tasks?split=evolve&flagged=false")
        client.list_blocked_learning_versions("w", "b")
        self.assertEqual(self.last()["path"], prefix + "/blocked-versions")
        client.unblock_learning_version("w", "b", "a/b")
        self.assertEqual((self.last()["method"], self.last()["path"]),
                         ("DELETE", prefix + "/blocked-versions/a%2Fb"))
        patch = {"confirm": True}
        client.edit_learning_task("w", "b", "a/b", patch)
        self.assertEqual((self.last()["method"], self.last()["path"], self.last()["body"]),
                         ("PATCH", prefix + "/tasks/a%2Fb", patch))
        material = b"input,expected\nhello,hi\n"
        client.import_learning_tasks("w", "b", material, "text/csv", "support tickets.csv")
        self.assertEqual(self.last()["path"], prefix + "/tasks/import?filename=support+tickets.csv")
        self.assertEqual((self.last()["body"], self.last()["media"]), (material, "text/csv"))
        client.list_learning_tasks("w", "b", split="held-out", confirmed=False)
        self.assertEqual(self.last()["path"], prefix + "/tasks?split=held-out&confirmed=false")
        client.confirm_learning_tasks("w", "b", ["a", "b"])
        self.assertEqual((self.last()["method"], self.last()["path"], self.last()["body"]),
                         ("POST", prefix + "/tasks/confirm", {"taskIds": ["a", "b"]}))
        client.recheck_learning_task("w", "b", "a/b")
        self.assertEqual((self.last()["method"], self.last()["path"]), ("POST", prefix + "/tasks/a%2Fb/recheck"))
        client.recheck_learning_tasks("w", "b")
        self.assertEqual((self.last()["path"], self.last()["body"]), (prefix + "/tasks/recheck", {}))
        client.recheck_learning_tasks("w", "b", [])
        self.assertEqual((self.last()["path"], self.last()["body"]), (prefix + "/tasks/recheck", {"taskIds": []}))
        client.recheck_learning_tasks("w", "b", ["a"])
        self.assertEqual(self.last()["body"], {"taskIds": ["a"]})
        client.start_learning_loop("w", "b", key="start-1")
        self.assertEqual((self.last()["method"], self.last()["path"], self.last()["key"]),
                         ("POST", prefix + "/start", "start-1"))
        client.rollback_learning_round("w", "b", {"roundId": "r1"}, key="rb-1")
        self.assertEqual((self.last()["method"], self.last()["path"], self.last()["key"]),
                         ("POST", prefix + "/rollback", "rb-1"))
        client.close_operation("w", "op-1")
        self.assertEqual((self.last()["method"], self.last()["path"], self.last()["body"]),
                         ("POST", "/v1/workspaces/w/operations/op-1/close", {}))
        client.close_operation("w", "op-1", operation_path="/v1/workspaces/w/bundles")
        self.assertEqual(self.last()["body"], {"operationPath": "/v1/workspaces/w/bundles"})
        client.list_learning_imports("w", "b")
        self.assertEqual((self.last()["method"], self.last()["path"]), ("GET", prefix + "/tasks/imports"))
        client.export_held_out_tasks("w", "b")
        self.assertEqual(self.last()["path"], prefix + "/held-out-tasks/export")
        self.assertEqual(self.last()["session"], "session")

    def test_listing_methods_use_the_workspace_routes(self):
        c = self.client
        cases = [
            (lambda: c.list_workspaces(limit=5), "/v1/workspaces?limit=5"),
            (lambda: c.list_bundles("w", cursor="x y"), "/v1/workspaces/w/bundles?limit=50&cursor=x+y"),
            (lambda: c.list_channels("w", "b"), "/v1/workspaces/w/bundles/b/channels?limit=50"),
        ]
        for call, path in cases:
            with self.subTest(path=path):
                self.assertEqual(call(), {"items": [], "nextCursor": None})
                self.assertEqual((self.last()["method"], self.last()["path"]), ("GET", path))

    def test_bundle_setup_posts_one_keyed_write(self):
        request = {
            "name": "Support",
            "origin": "created",
            "channel": "stable",
            "payload": {"schemaVersion": 1, "files": []},
            "reason": "Initial release",
        }
        self.client.create_bundle_setup("w", request, "setup-1")
        call = self.last()
        self.assertEqual(
            (call["method"], call["path"], call["key"], call["body"]),
            ("POST", "/v1/workspaces/w/bundle-setups", "setup-1", request),
        )

    def test_connection_id_marks_delivery_reads_only(self):
        connection = "0D6B1E8C-0000-4000-8000-000000000001"
        client = AcclimateClient(self.url, "token", "scope", connection_id=connection)
        self.recorder.response = json.loads((FIXTURES / "version-v1.json").read_text())
        client.get_version("w", "b", "v")
        self.assertEqual(self.last()["connection"], connection.lower())
        client.list_bundles("w")
        self.assertIsNone(self.last()["connection"])
        with self.assertRaisesRegex(ValueError, "connection_id must be a UUID"):
            AcclimateClient(self.url, "token", "scope", connection_id="not-a-uuid")

    def test_learning_inspection_preserves_candidate_and_memory_records(self):
        candidate: types.LearningCandidate = {
            "sample": 1, "status": "dropped", "dropReason": "scanner-rejected",
            "rationale": None, "changes": None,
            "scan": {"clean": False, "findings": [{"rule": "email", "field": "rationale", "path": None}]},
            "diagnosis": {"problem": {"id": "P1"}, "predicted": ["case-a"]},
            "screen": None, "versionId": None, "evaluationId": None, "evolveScore": None,
        }
        selection: types.LearningSelection = {
            "decision": "keep", "sample": None, "versionId": None, "digest": None,
            "reason": "Keep the incumbent", "model": "optimizer", "inputDigest": "sha256:input",
        }
        self.recorder.response = {"candidates": [candidate], "selection": selection}
        actual = self.client.get_learning_round("w", "b", "r")
        self.assertEqual(actual["candidates"], [candidate])
        self.assertEqual(actual["selection"], selection)
        provenance: types._LearningMemoryProvenance = {
            "domain": "support", "benchmark": "tickets", "policyModel": "policy", "round": 1,
        }
        memory: types.LearningMemory = {
            "currentRevision": 2, "memoryRevision": 1, "memoryDigest": "sha256:memory",
            "improvementMemory": {
                "schemaVersion": 1, "memoryRevision": 1,
                "problems": [{"id": "P1", "rootCause": "Stops early", "openedRound": 1, "attempts": [{
                    "round": 1, "sample": 2, "accepted": True, "backfilled": False,
                    "what": {"rationale": "Retry", "changes": {"edits": [], "files": []}},
                    "files": ["AGENTS.md"], "predicted": ["case-a"], "fixed": ["case-a"],
                    "missed": [], "passed": 5, "total": 5, "domain": "support",
                    "provenance": provenance,
                }]}],
            },
            "records": [{
                "revision": 1, "problemId": "P1", "roundId": "r", "round": 1, "versionId": "v",
                "provenance": {**provenance, "evolveRevision": 2,
                               "optimizerModel": "optimizer"},
            }],
        }
        self.recorder.response = memory
        self.assertEqual(self.client.get_learning_memory("w", "b", revision=1), memory)

    def test_offline_policy_matches_the_typescript_shape(self):
        with tempfile.TemporaryDirectory() as tmp:
            for offline in (
                {"max_age_ms": -1},
                {"max_age_ms": 31 * 86400 * 1000},
                {"max_age_ms": True},
                {"pinned_version_id": ""},
                {"max_age_ms": 1, "pinned_version_id": "v"},
                {"maxAgeMs": 1},
                60,
            ):
                with self.subTest(offline=offline), self.assertRaises(ValueError):
                    resolve_and_cache(
                        self.client, "w", "b", channel="stable", cache_dir=tmp + "/cache",
                        offline=offline,  # type: ignore[arg-type]
                    )
            self.assertEqual(self.recorder.calls, [], "invalid policies must fail before any request")


class ReferenceDocsTest(unittest.TestCase):
    def test_python_reference_lists_every_client_method(self):
        references = ROOT / "apps" / "docs" / "content" / "docs" / "reference"
        documented = set(re.findall(r"`([a-z_]+)`", (references / "python-sdk.mdx").read_text()))
        # The Python reference names each method as the snake_case form of a TypeScript one.
        documented |= {
            re.sub(r"(?<!^)([A-Z])", r"_\1", name).lower()
            for name in re.findall(r"`([a-z][A-Za-z]+)`", (references / "typescript-sdk.mdx").read_text())
        }
        aliases = {
            name for name, value in vars(AcclimateClient).items()
            if callable(value) and value.__name__ != name
        }
        public = {
            name for name, value in vars(AcclimateClient).items()
            if callable(value) and not name.startswith("_")
        }
        self.assertEqual(sorted(public - documented), [])
        self.assertEqual(sorted(aliases), [], "the deprecated method aliases are gone")

    def test_python_reference_documents_every_non_wire_public_export(self):
        python_ref = (ROOT / "apps" / "docs" / "content" / "docs" / "reference" / "python-sdk.mdx").read_text()
        documented = set(re.findall(r"`([A-Za-z_][A-Za-z0-9_]*)`", python_ref))
        non_wire = set(acclimate.__all__) - set(types.__all__)
        self.assertEqual(sorted(non_wire - documented), [])


class NamespaceTest(unittest.TestCase):
    def test_removed_workflow_exports_are_absent(self):
        for name in ("Proposal", "Comparison", "Draft", "EvaluationHandoff",
                     "EvaluationProgressReporter"):
            self.assertFalse(hasattr(acclimate, name), name)
        for name in ("create_proposal", "create_draft", "create_comparison", "start_evaluation",
                     "report_comparison_policy_receipt"):
            self.assertFalse(hasattr(AcclimateClient, name), name)

    def test_root_exports_only_public_sdk_names(self):
        for helper in ("Literal", "TypedDict", "NotRequired", "Any", "Generic", "TypeVar"):
            self.assertNotIn(helper, dir(acclimate))
            self.assertNotIn(helper, acclimate.__all__)
        self.assertEqual(len(acclimate.__all__), len(set(acclimate.__all__)))
        for name in acclimate.__all__:
            self.assertTrue(hasattr(acclimate, name), name)
        self.assertLessEqual(set(types.__all__), set(acclimate.__all__))

    def test_every_public_wire_type_is_listed(self):
        typing_helpers = {"Any", "Generic", "Literal", "NotRequired", "TypedDict", "TypeVar"}
        defined = {
            name for name, value in vars(types).items()
            if not name.startswith("_") and name not in typing_helpers and (
                getattr(value, "__module__", None) == "acclimate.types"
                or get_origin(value) is Literal
            )
        }
        self.assertLessEqual(defined, set(types.__all__))

    def test_api_error_uses_snake_case_only(self):
        error = ApiError(409, "conflict", "message", "req-1")
        self.assertEqual(error.request_id, "req-1")
        self.assertFalse(hasattr(error, "requestId"))


def contract_schemas() -> dict[str, dict]:
    """The contract's object schemas by name. A ``oneOf`` or enum schema has no properties to compare."""
    schemas = json.loads((ROOT / "contracts" / "openapi.json").read_text())["components"]["schemas"]
    return {name: schema for name, schema in schemas.items() if "properties" in schema}


# Every TypedDict that acclimate.types defines, without aliases such as OfflinePolicy. The contract
# tests below compare each one with the schema of the same name, so a new class is checked without
# being added to a list here.
WIRE_TYPES = {
    name: value for name, value in vars(types).items()
    if is_typeddict(value) and value.__module__ == "acclimate.types" and value.__name__ == name
}

# Classes whose contract schema has another name.
SCHEMA_NAME = {
    "ConnectionCredential": "IssuedConnectionCredential",
    "CreateReleaseRequest": "PromoteRequest",
    "Release": "Promotion",
    "ReleasePage": "PromotionPage",
}

# Classes with no schema of their own in components.schemas: SDK-side shapes, and wire shapes the
# contract describes inline or not at all. Nothing compares these with the contract. Move a name
# out of this set when the contract gains its schema.
NO_SCHEMA = {
    "BlockedLearningVersion",
    "BundleFile",
    "ConnectionCredentialSummary",
    "LearningFailureCause",
    "LearningHeldOutRollout",
    "LearningImport",
    "LearningImportSummary",
    "LearningRollback",
    "LearningRoundPage",
    "LearningTaskConfirmation",
    "LearningTaskEdit",
    "LearningTaskPage",
    "LearningTaskReceipt",
    "LearningTaskRecheck",
    "LearningTaskRequest",
    "LearningTaskRevision",
    "LearningTrial",
    "LearningTrialReceipt",
    "LearningUsage",
    "LearningUsageDay",
    "ModelProvider",
    "ModelProviderRequest",
    "OfflinePinnedVersion",
    "OperationClosed",
    "OperationCommitted",
    "OperationNotObserved",
    "Page",
    "ReleaseResult",
    "VerifiedVersion",
    "VerifiedVersionConnection",
    # Private classes for objects the contract nests inside another schema.
    "_IncompleteCheck",
    "_LearningAlert",
    "_LearningCaseReport",
    "_LearningCaseSummary",
    "_LearningEdit",
    "_LearningEvaluationIdentity",
    "_LearningFileDelete",
    "_LearningFileWrite",
    "_LearningFinding",
    "_LearningImprovementMemory",
    "_LearningMemoryProblem",
    "_LearningMemoryProvenance",
    "_LearningMemoryRecord",
    "_LearningMemoryStoredProvenance",
    "_LearningMemoryWhat",
    "_LearningNewProblem",
    "_LearningProblemId",
    "_LearningProgress",
    "_LearningScan",
    "_LearningScreen",
    "_LearningSettingRequest",
    "_LearningTaskConfirmationResult",
    "_LearningTrialError",
    "_LearningTrialVerdict",
    "_ProviderVerification",
    "_SetAsideRow",
    "_VerifiedModel",
}

# Deliberate differences, as "Class.field" and what the SDK declares. Each one must still differ
# from the contract, so an entry cannot outlive its reason.
DELIBERATE = {
    # The service fills these four from the path, the credential's connection and the version when
    # a body omits them. The SDK's reporter always sends them, and report_started() returns this
    # type as the complete receipt an application stores with its job, so they stay required. The
    # TypeScript SDK's contract test lists the same four.
    "DeliveryReceiptRequest.connectionId": "required",
    "DeliveryReceiptRequest.workspaceId": "required",
    "DeliveryReceiptRequest.bundleId": "required",
    "DeliveryReceiptRequest.digest": "required",
}


def schema_name(name: str) -> str:
    """The contract schema a class is compared with. A private class drops its underscore."""
    return SCHEMA_NAME.get(name, name.removeprefix("_"))


class OpenApiContractTest(unittest.TestCase):
    def test_release_request_schema_matches_both_sdks(self):
        schemas = json.loads((ROOT / "contracts" / "openapi.json").read_text())["components"]["schemas"]
        schema = schemas["PromoteRequest"]
        fields = {"versionId", "expectedRevision", "unevaluatedReason"}
        self.assertEqual(set(schema["properties"]), fields)
        self.assertEqual(set(types.CreateReleaseRequest.__required_keys__), fields)
        ts_types = (ROOT / "packages" / "sdk" / "src" / "types.ts").read_text()
        body = re.search(r"export interface CreateReleaseRequest \{(.*?)\n\}", ts_types, re.S).group(1)
        self.assertEqual(set(re.findall(r"^\s+(\w+):", body, re.M)), fields)

    def test_every_wire_type_is_compared_with_the_contract_or_listed_as_having_no_schema(self):
        schemas = contract_schemas()
        unclassified = sorted(
            name for name in WIRE_TYPES if schema_name(name) not in schemas and name not in NO_SCHEMA
        )
        self.assertEqual(unclassified, [], "add a contract schema, a SCHEMA_NAME entry or a NO_SCHEMA entry")
        stale = sorted(
            name for name in NO_SCHEMA if name not in WIRE_TYPES or schema_name(name) in schemas
        )
        self.assertEqual(stale, [], "NO_SCHEMA names a class that is gone or now has a schema")
        for name, renamed in SCHEMA_NAME.items():
            self.assertIn(name, WIRE_TYPES, "SCHEMA_NAME names a missing class")
            self.assertIn(renamed, schemas, "SCHEMA_NAME names a missing schema")

    def test_wire_types_match_openapi_contract_on_field_names_and_requiredness(self):
        schemas = contract_schemas()
        differences: list[str] = []
        used: set[str] = set()
        compared = 0
        for name, wire_type in WIRE_TYPES.items():
            schema = schemas.get(schema_name(name))
            if schema is None:
                continue
            compared += 1
            # Both sets include the keys a TypedDict inherits.
            declared = {
                **{field: "required" for field in wire_type.__required_keys__},
                **{field: "optional" for field in wire_type.__optional_keys__},
            }
            for field in schema["properties"]:
                contract = "required" if field in schema.get("required", []) else "optional"
                sdk = declared.get(field)
                key = f"{name}.{field}"
                if sdk is None:
                    differences.append(f"{key}: missing from types.py, {contract} in the contract")
                elif sdk != contract:
                    if DELIBERATE.get(key) == sdk:
                        used.add(key)
                    else:
                        differences.append(f"{key}: {sdk} in types.py, {contract} in the contract")
            differences += [
                f"{name}.{field}: in types.py, missing from the contract"
                for field in declared if field not in schema["properties"]
            ]
        self.assertEqual(differences, [])
        self.assertEqual(
            sorted(set(DELIBERATE) - used), [], "DELIBERATE lists a difference that no longer exists"
        )
        # Guards the matching: a regression that matched nothing would otherwise pass.
        self.assertGreaterEqual(compared, 30)

    def test_key_enums_and_metadata_match_openapi_contract(self):
        spec = json.loads((ROOT / "contracts" / "openapi.json").read_text())
        schemas = spec["components"]["schemas"]
        ts_types = (ROOT / "packages" / "sdk" / "src" / "types.ts").read_text()
        sdk_version = json.loads((ROOT / "packages" / "sdk" / "package.json").read_text())["version"]
        self.assertEqual(spec["info"]["version"], sdk_version)
        for path, methods in spec["paths"].items():
            for method, operation in methods.items():
                if method.lower() in {"get", "post", "put", "patch", "delete"}:
                    with self.subTest(route=f"{method.upper()} {path}"):
                        self.assertTrue(operation.get("operationId"))
                        self.assertNotEqual(set(operation.get("responses", {})), {"default"})

        def ts_union(name: str) -> set[str]:
            match = re.search(rf"export type {name} =\s*(.*?);", ts_types, re.S)
            self.assertIsNotNone(match, name)
            return set(re.findall(r"'([^']+)'", match.group(1)))

        def py_enum(annotation: object) -> set[str]:
            values: set[str] = set()
            for arg in get_args(annotation):
                if get_args(arg):
                    values |= py_enum(arg)
                else:
                    values.add(arg)
            return values

        enum_checks = [
            (
                "CompatibilityTarget",
                set(schemas["CompatibilityTarget"]["enum"]),
                py_enum(types.CompatibilityTarget),
                ts_union("CompatibilityTarget"),
            ),
            (
                "FileKind",
                set(schemas["BundlePayload"]["properties"]["files"]["items"]["properties"]["kind"]["enum"]),
                py_enum(types.FileKind),
                ts_union("FileKind"),
            ),
            (
                "BundleOrigin",
                set(schemas["Bundle"]["properties"]["origin"]["enum"]),
                py_enum(types.BundleOrigin),
                ts_union("BundleOrigin"),
            ),
            (
                "ConnectionCredentialKind",
                set(schemas["IssueConnectionCredentialRequest"]["properties"]["kind"]["enum"]),
                py_enum(types.ConnectionCredentialKind),
                ts_union("ConnectionCredentialKind"),
            ),
            (
                "LearningLoopStatus",
                set(schemas["LearningLoop"]["properties"]["status"]["enum"]),
                py_enum(types.LearningLoopStatus),
                ts_union("LearningLoopStatus"),
            ),
            (
                "LearningEvaluationStatus",
                set(schemas["LearningEvaluation"]["properties"]["status"]["enum"]),
                py_enum(types.LearningEvaluationStatus),
                ts_union("LearningEvaluationStatus"),
            ),
        ]
        for label, oa_values, py_values, ts_values in enum_checks:
            with self.subTest(enum=label):
                self.assertEqual(oa_values, py_values)
                self.assertEqual(oa_values, ts_values)


class PythonVersionGuardTest(unittest.TestCase):
    def test_old_interpreters_get_a_readable_error(self):
        with self.assertRaises(ImportError) as caught:
            require_supported_python((3, 9, 5, "final", 0))
        self.assertIn("acclimate-sdk requires Python 3.11+, found 3.9.5", str(caught.exception))
        require_supported_python((3, 11, 0, "final", 0))

    def test_guard_runs_before_typing_imports_on_a_real_old_interpreter(self):
        old = next((path for path in map(shutil.which, ("python3.9", "python3.10")) if path), None)
        if old is None:
            self.skipTest("no Python 3.9 or 3.10 interpreter on PATH")
        result = subprocess.run(
            [old, "-c", "import acclimate"], cwd=ROOT / "python", capture_output=True, text=True,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("acclimate-sdk requires Python 3.11+", result.stderr)
        self.assertNotIn("NotRequired", result.stderr)


if __name__ == "__main__":
    unittest.main()
