import type { DocumentReference } from "firebase-admin/firestore";
import { db } from "../shared/firebase";
import { OPS_DOC, ORDER_PRIVATE } from "./ops_model";

export * from "./ops_model";

/** orders/{id}/private/ops (see ops_model.ts). */
export function opsRef(order: string | DocumentReference): DocumentReference {
  const ref = typeof order === "string" ? db.collection("orders").doc(order) : order;
  return ref.collection(ORDER_PRIVATE).doc(OPS_DOC);
}
