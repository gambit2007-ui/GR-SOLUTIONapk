import { addDoc, collection, doc, updateDoc } from 'firebase/firestore';
import { db } from '../firebase';
import type { Customer } from '../types';
import { sanitizeFirestorePayload } from '../utils/firestoreSanitizer';
import { assertCustomerAttachmentSize } from '../utils/customerAttachmentSize';

export const createCollaborator = async (collaborator: Customer): Promise<void> => {
  assertCustomerAttachmentSize(collaborator);
  const { id: _id, credigrupo: _credigrupo, collaboratorId: _collaboratorId, ...payload } = collaborator;
  await addDoc(collection(db, 'colaboradores'), sanitizeFirestorePayload({
    ...payload,
    archived: false,
    createdAt: Date.now(),
  }));
};

export const updateCollaborator = async (collaborator: Customer): Promise<void> => {
  assertCustomerAttachmentSize(collaborator);
  const { id, credigrupo: _credigrupo, collaboratorId: _collaboratorId, createdAt: _createdAt, ...payload } = collaborator;
  await updateDoc(doc(db, 'colaboradores', id), sanitizeFirestorePayload(payload));
};
