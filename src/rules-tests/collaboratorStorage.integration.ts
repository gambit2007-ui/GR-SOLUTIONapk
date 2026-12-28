import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertFails, assertSucceeds, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { deleteObject, ref, uploadBytes } from 'firebase/storage';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

let environment: RulesTestEnvironment;
const bucket = 'gs://demo-gr-collaborator-storage.appspot.com';

beforeAll(async () => {
  if (!process.env.FIREBASE_STORAGE_EMULATOR_HOST) throw new Error('STORAGE_EMULATOR_REQUIRED');
  environment = await initializeTestEnvironment({ projectId: 'demo-gr-collaborator-storage',
    firestore: { rules: readFileSync('firestore.rules', 'utf8') },
    storage: { rules: readFileSync('storage.rules', 'utf8') },
  });
});

beforeEach(async () => {
  await environment.clearFirestore();
  await environment.clearStorage();
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'settings', 'accessControl'), { enforced: true });
    await setDoc(doc(db, 'authorizedUsers', 'admin'), { role: 'ADMIN' });
    await setDoc(doc(db, 'authorizedUsers', 'user'), { role: 'USER' });
  });
});

afterAll(async () => { await environment?.cleanup(); });

describe('anexos de colaboradores', () => {
  it('permite envio ao admin com claim', async () => {
    const adminClaim = environment.authenticatedContext('claim-admin', { admin: true }).storage(bucket);
    await assertSucceeds(uploadBytes(ref(adminClaim, 'colaboradores/joao/documentos/claim.pdf'),
      new Uint8Array([37, 80, 68, 70]), { contentType: 'application/pdf' }));
  });

  it('permite envio apenas ao admin por papel e preserva os arquivos contra exclusao', async () => {
    const admin = environment.authenticatedContext('admin').storage(bucket);
    const user = environment.authenticatedContext('user').storage(bucket);
    const path = 'colaboradores/joao/documentos/identidade.pdf';
    const bytes = new Uint8Array([37, 80, 68, 70]);
    expect((await getDoc(doc(environment.authenticatedContext('admin').firestore(), 'authorizedUsers', 'admin'))).data()?.role).toBe('ADMIN');
    await assertFails(uploadBytes(ref(user, path), bytes, { contentType: 'application/pdf' }));
    await assertSucceeds(uploadBytes(ref(admin, path), bytes, { contentType: 'application/pdf' }));
    await assertFails(deleteObject(ref(admin, path)));
  });
});
