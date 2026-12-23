// Regression test for HIV.D4.DT, sequential W4SS + CRP algorithm (rows .03 to .06).
// Compiles the CQL in input/cql and evaluates "Guidance" for synthetic patients.
//
// Run from the repository root (each run downloads the model info files and FHIRHelpers):
//   npm install --no-save --ignore-scripts @cqframework/cql@5.9.0 cql-execution@3.3.2 cql-exec-fhir@2.2.0
//   node --test input/testing/HIVD4DTLogic.test.mjs
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
globalThis.require = require; // needed by @cqframework/cql under Node

const cqlDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../cql');
const cqframework = 'https://raw.githubusercontent.com/cqframework/clinical_quality_language';
const downloads = {
  'FHIRHelpers-4.0.1.cql': `${cqframework}/v3.26.0/Src/java/quick/src/main/resources/org/hl7/fhir/FHIRHelpers-4.0.1.cql`,
  'fhir-modelinfo-4.0.1.xml': `${cqframework}/v3.26.0/Src/java/quick/src/main/resources/org/hl7/fhir/fhir-modelinfo-4.0.1.xml`,
  'system-modelinfo.xml': `${cqframework}/v5.9.0/cql/src/commonMain/resources/org/hl7/elm/r1/system-modelinfo.xml`,
};
const libraryNames = [
  'WHOCommon', 'WHOConcepts', 'WHOElements', 'HIVConcepts', 'HIVConceptsCustom', 'HIVCommon',
  'HIVElements', 'HIVEncounterElements', 'HIVD4DTLogic',
];
const now = '2026-01-15T12:00:00.000Z';
const encounterId = 'encounter-1';

let work, libraries, codes, system, cql, cqlFhir;

before(async () => {
  const { NamespaceManager } = await import('@cqframework/cql/cql');
  const c2e = await import('@cqframework/cql/cql-to-elm');
  cql = require('cql-execution');
  cqlFhir = require('cql-exec-fhir');

  work = fs.mkdtempSync(path.join(os.tmpdir(), 'hivd4dt-'));
  for (const [name, url] of Object.entries(downloads)) {
    const response = await fetch(url);
    assert.ok(response.ok, `${url}: ${response.status}`);
    fs.writeFileSync(path.join(work, name), await response.text());
  }
  for (const name of libraryNames) {
    fs.copyFileSync(path.join(cqlDir, `${name}.cql`), path.join(work, `${name}.cql`));
  }

  const dir = c2e.stringAsPath(work);
  const models = new c2e.ModelManager(new NamespaceManager());
  models.modelInfoLoader.registerModelInfoProvider(new c2e.DefaultModelInfoProvider(dir));
  const manager = new c2e.LibraryManager(models);
  manager.librarySourceLoader.registerProvider(new c2e.DefaultLibrarySourceProvider(dir));
  libraries = {};
  for (const name of ['FHIRHelpers-4.0.1', ...libraryNames]) {
    const source = fs.readFileSync(path.join(work, `${name}.cql`), 'utf8');
    const elm = JSON.parse(c2e.CqlTranslator.fromText(source, manager).toJson());
    const errors = (elm.library.annotation ?? []).filter(a => a.errorSeverity === 'error');
    assert.deepEqual(errors, [], `${name} does not compile`);
    libraries[elm.library.identifier.id] = elm;
  }

  const concepts = fs.readFileSync(path.join(cqlDir, 'HIVConcepts.cql'), 'utf8');
  system = concepts.match(/codesystem "HIVConcepts": '([^']+)'/)[1];
  codes = Object.fromEntries([...concepts.matchAll(/^code "([^"]+)": '([^']+)'/gm)].map(m => [m[1], m[2]]));
});

after(() => work && fs.rmSync(work, { recursive: true, force: true }));

const concept = name => {
  assert.ok(codes[name], `unknown concept ${name}`);
  return { coding: [{ system, code: codes[name] }] };
};
const observation = (name, value) => ({
  resourceType: 'Observation', id: codes[name], status: 'final', code: concept(name),
  subject: { reference: 'Patient/p' }, encounter: { reference: `Encounter/${encounterId}` },
  effectiveDateTime: now, ...value,
});

async function guidance({ symptom, crp }) {
  const resources = [
    { resourceType: 'Patient', id: 'p', birthDate: '1990-01-01' },
    observation('TB screening algorithm', {
      valueCodeableConcept: concept('Sequential positive screening algorithm with W4SS and CRP'),
    }),
    observation('Symptoms of TB', { valueCodeableConcept: concept(symptom) }),
  ];
  if (crp !== undefined) {
    resources.push(observation('C reactive protein test result', { valueInteger: crp }));
  }
  const patients = cqlFhir.PatientSource.FHIRv401();
  patients.loadBundles([{ resourceType: 'Bundle', type: 'collection', entry: resources.map(resource => ({ resource })) }]);
  const library = new cql.Library(libraries.HIVD4DTLogic, new cql.Repository(libraries));
  const executor = new cql.Executor(library, new cql.CodeService({}), { EncounterId: encounterId });
  const results = await executor.exec(patients, cql.DateTime.parse(now));
  return [results.patientResults.p.Guidance].flat().join('');
}

test('no symptoms: screen negative', async () => {
  assert.match(await guidance({ symptom: 'None' }), /^Screen negative for TB/);
});

test('symptoms, CRP not done: perform CRP', async () => {
  assert.match(await guidance({ symptom: 'Current cough' }), /^Perform C reative protein test/);
});

for (const crp of [3, 5]) {
  test(`symptoms, CRP ${crp} mg/L: screen negative`, async () => {
    const text = await guidance({ symptom: 'Current cough', crp });
    assert.match(text, /^Screen negative for TB\.  Explore alternate diagnosis\.  Assess for TPT\./);
    assert.doesNotMatch(text, /Screen positive for TB/);
  });
}

for (const crp of [6, 40]) {
  test(`symptoms, CRP ${crp} mg/L: screen positive, refer`, async () => {
    const text = await guidance({ symptom: 'Current cough', crp });
    assert.match(text, /^Screen positive for TB\.  Refer for diagnostic evaluation/);
    assert.doesNotMatch(text, /Screen negative for TB/);
  });
}
