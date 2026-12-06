import { Schema, model, type Types } from "mongoose";

interface ReadRecord {
  conversationId: Types.ObjectId;
  userId: Types.ObjectId;
  lastReadSequence: number;
}
const schema = new Schema<ReadRecord>({
  conversationId: { type: Schema.Types.ObjectId, required: true },
  userId: { type: Schema.Types.ObjectId, required: true },
  lastReadSequence: { type: Number, required: true, min: 1 }
}, { timestamps: true, versionKey: false, autoCreate: false, autoIndex: false });
schema.index({ conversationId: 1, userId: 1 }, { unique: true });
export const ConversationRead = model("ExperimentalConversationRead", schema, "experimental_chat_read_states");
