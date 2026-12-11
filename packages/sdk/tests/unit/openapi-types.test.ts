import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

const typesUrl = new URL('../../src/types.ts', import.meta.url);
const contractUrl = new URL('../../../../contracts/openapi.json', import.meta.url);

type Requiredness = 'required' | 'optional';
interface Schema {
  required?: string[];
  properties?: Record<string, unknown>;
}

const schemas: Record<string, Schema> = JSON.parse(readFileSync(contractUrl, 'utf8')).components
  .schemas;
const source = ts.createSourceFile(
  'types.ts',
  readFileSync(typesUrl, 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);
const interfaces = new Map<string, ts.InterfaceDeclaration>();
for (const statement of source.statements)
  if (ts.isInterfaceDeclaration(statement)) interfaces.set(statement.name.text, statement);

/** SDK interfaces whose contract schema has another name. */
const SCHEMA_NAME: Record<string, string> = {
  CreateReleaseRequest: 'PromoteRequest',
  Release: 'Promotion',
  ReleasePage: 'PromotionPage',
  ConnectionCredential: 'IssuedConnectionCredential',
};

/**
 * Interfaces with no schema of their own in `components.schemas`: SDK-side shapes, and wire shapes
 * the contract describes inline or not at all. Nothing checks these. Move a name out of this list
 * when the contract gains its schema.
 */
const NO_SCHEMA = new Set([
  'ApiErrorBody',
  'BlockedLearningVersion',
  'BundleFile',
  'LearningFailureCause',
  'LearningHeldOutRollout',
  'LearningImport',
  'LearningImportSummary',
  'LearningRollback',
  'LearningTaskConfirmation',
  'LearningTaskEdit',
  'LearningTaskPage',
  'LearningTaskReceipt',
  'LearningTaskRecheck',
  'LearningTaskRequest',
  'LearningTaskRevision',
  'LearningTrial',
  'LearningTrialReceipt',
  'LearningUsage',
  'LearningUsageDay',
  'ListOptions',
  'ModelProvider',
  'ModelProviderRequest',
  'Page',
  'VerifiedVersion',
]);

/**
 * Deliberate differences, as `Interface.field` and what the SDK declares. Each one must still
 * differ from the contract, so an entry cannot outlive its reason.
 */
const DELIBERATE: Record<string, Requiredness> = {
  // The service fills these four from the path, the credential's connection and the version when
  // a body omits them. The SDK's reporter always sends them, and `reportStarted()` returns this
  // type as the complete receipt an application stores with its job, so they stay required.
  'DeliveryReceiptRequest.connectionId': 'required',
  'DeliveryReceiptRequest.workspaceId': 'required',
  'DeliveryReceiptRequest.bundleId': 'required',
  'DeliveryReceiptRequest.digest': 'required',
};

/** Every field of an interface with its requiredness, including the fields it inherits. */
function fieldsOf(name: string): Map<string, Requiredness> {
  const declaration = interfaces.get(name);
  assert.ok(declaration, `types.ts has no interface ${name}`);
  const fields = new Map<string, Requiredness>();
  for (const clause of declaration.heritageClauses ?? []) {
    for (const base of clause.types) {
      const baseName = base.expression.getText(source);
      if (baseName !== 'Omit') {
        assert.equal(base.typeArguments, undefined, `${name} extends an unsupported ${baseName}<>`);
        for (const [field, requiredness] of fieldsOf(baseName)) fields.set(field, requiredness);
        continue;
      }
      const [from, omitted] = base.typeArguments ?? [];
      assert.ok(from && omitted, `${name} extends a malformed Omit`);
      const dropped = new Set(
        (ts.isUnionTypeNode(omitted) ? [...omitted.types] : [omitted]).map((member) => {
          assert.ok(
            ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal),
            `${name} omits a key this test cannot read`,
          );
          return member.literal.text;
        }),
      );
      for (const [field, requiredness] of fieldsOf(from.getText(source)))
        if (!dropped.has(field)) fields.set(field, requiredness);
    }
  }
  for (const member of declaration.members) {
    assert.ok(
      ts.isPropertySignature(member) && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)),
      `${name} has a member this test cannot read`,
    );
    fields.set(member.name.text, member.questionToken ? 'optional' : 'required');
  }
  return fields;
}

test('every interface in types.ts is compared with the contract or listed as having no schema', () => {
  const unclassified = [...interfaces.keys()].filter(
    (name) => !schemas[SCHEMA_NAME[name] ?? name]?.properties && !NO_SCHEMA.has(name),
  );
  assert.deepEqual(unclassified, [], 'add a contract schema, a SCHEMA_NAME entry or a NO_SCHEMA entry');
  const stale = [...NO_SCHEMA].filter(
    (name) => !interfaces.has(name) || schemas[SCHEMA_NAME[name] ?? name]?.properties,
  );
  assert.deepEqual(stale, [], 'NO_SCHEMA names an interface that is gone or now has a schema');
  for (const [name, schemaName] of Object.entries(SCHEMA_NAME)) {
    assert.ok(interfaces.has(name), `SCHEMA_NAME names a missing interface ${name}`);
    assert.ok(schemas[schemaName]?.properties, `SCHEMA_NAME names a missing schema ${schemaName}`);
  }
});

test('types.ts interfaces match the OpenAPI contract on field names and requiredness', () => {
  const differences: string[] = [];
  const used = new Set<string>();
  let compared = 0;
  for (const name of interfaces.keys()) {
    const schema = schemas[SCHEMA_NAME[name] ?? name];
    if (!schema?.properties) continue;
    compared++;
    const declared = fieldsOf(name);
    const required = new Set(schema.required ?? []);
    for (const field of Object.keys(schema.properties)) {
      const contract: Requiredness = required.has(field) ? 'required' : 'optional';
      const sdk = declared.get(field);
      if (sdk === undefined) {
        differences.push(`${name}.${field}: missing from types.ts, ${contract} in the contract`);
      } else if (sdk !== contract) {
        const key = `${name}.${field}`;
        if (DELIBERATE[key] === sdk) used.add(key);
        else differences.push(`${key}: ${sdk} in types.ts, ${contract} in the contract`);
      }
    }
    for (const field of declared.keys())
      if (!Object.hasOwn(schema.properties, field))
        differences.push(`${name}.${field}: in types.ts, missing from the contract`);
  }
  assert.deepEqual(differences, []);
  assert.deepEqual(
    Object.keys(DELIBERATE).filter((key) => !used.has(key)),
    [],
    'DELIBERATE lists a difference that no longer exists',
  );
  // Guards the parser: a regression that matched nothing would otherwise pass.
  assert.ok(compared >= 30, `compared only ${compared} interfaces`);
});

/** The string literals a field's union names, without its open `string & {}` member. */
function literalsOf(name: string, field: string): string[] {
  const member = interfaces
    .get(name)
    ?.members.find(
      (candidate): candidate is ts.PropertySignature =>
        ts.isPropertySignature(candidate) && candidate.name.getText(source) === field,
    );
  assert.ok(member?.type, `types.ts has no ${name}.${field}`);
  return (ts.isUnionTypeNode(member.type) ? [...member.type.types] : [member.type])
    .filter(ts.isLiteralTypeNode)
    .map((node) => node.literal)
    .filter(ts.isStringLiteral)
    .map((literal) => literal.text)
    .sort();
}

test('role unions name the roles the contract gives each resource', () => {
  const roles = (schema: string) =>
    [...(schemas[schema]!.properties!.role as { enum: string[] }).enum].sort();
  // The contract leaves Workspace.role an open string. The service returns the caller's
  // membership role, or `operator` to a machine token.
  assert.deepEqual(literalsOf('Workspace', 'role'), [...roles('WorkspaceMember'), 'operator'].sort());
  assert.deepEqual(literalsOf('LearningEvaluation', 'role'), roles('LearningEvaluation'));
});
