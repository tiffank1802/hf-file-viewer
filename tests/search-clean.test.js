import assert from 'node:assert/strict';
import test from 'node:test';

import { dedupeSearchResults, fixMojibake, isStudentVisibleFile } from '../src/utils/files.js';

test('fixMojibake corrige les noms UTF-8 mal encodés', () => {
  assert.equal(fixMojibake('TD1 corrigÃ©.pdf'), 'TD1 corrigé.pdf');
  assert.equal(fixMojibake('MÃ©canique gÃ©nÃ©rale'), 'Mécanique générale');
  assert.equal(fixMojibake('Poly.pdf'), 'Poly.pdf');
});

test('isStudentVisibleFile masque les fichiers système et techniques', () => {
  assert.equal(isStudentVisibleFile({ path: '.project_cache/index.json', type: 'file' }), false);
  assert.equal(isStudentVisibleFile({ path: 'GM/run.bat', type: 'file' }), false);
  assert.equal(isStudentVisibleFile({ path: 'GM/.DS_Store', type: 'file' }), false);
  assert.equal(isStudentVisibleFile({ path: 'GM/Thumbs.db', type: 'file' }), false);
  assert.equal(isStudentVisibleFile({ path: 'GM/config.xml', type: 'file' }), false);
  assert.equal(isStudentVisibleFile({ path: 'GM/Poly.pdf', type: 'file' }), true);
  assert.equal(isStudentVisibleFile({ path: 'GM/3A GM', type: 'directory' }), true);
});

test('dedupeSearchResults regroupe les fichiers identiques avec alsoIn', () => {
  const input = [
    { path: 'GM/S5/Poly.pdf', name: 'Poly.pdf', type: 'file', size: 1024 },
    { path: 'GM/Archive/Poly.pdf', name: 'Poly.pdf', type: 'file', size: 1024 },
    { path: 'GM/S5/TD.pdf', name: 'TD.pdf', type: 'file', size: 2048 },
  ];
  const res = dedupeSearchResults(input);
  assert.equal(res.length, 2);
  assert.deepEqual(res[0].alsoIn, ['GM/Archive']);
  assert.equal(res[1].name, 'TD.pdf');
});
