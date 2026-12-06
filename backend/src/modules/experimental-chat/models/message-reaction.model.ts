import { Schema, model, type Types } from "mongoose";

export const supportedReactions = ["👍", "❤️", "😂", "🎉", "😮", "🙏"] as const;
interface ReactionRecord {
  conversationId: Types.ObjectId;
  messageId: Types.ObjectId;
  userId: Types.ObjectId;
  emoji: typeof supportedReactions[number];
}
const schema = new Schema<ReactionRecord>({
  conversationId: { type: Schema.Types.ObjectId, required: true },
  messageId: { type: Schema.Types.ObjectId, required: true },
  userId: { type: Schema.Types.ObjectId, required: true },
  emoji: { type: String, enum: supportedReactions, required: true }
}, { timestamps: { createdAt: true, updatedAt: false }, versionKey: false, autoCreate: false, autoIndex: false });
schema.index({ messageId: 1, userId: 1, emoji: 1 }, { unique: true });
export const MessageReaction = model("ExperimentalMessageReaction", schema, "experimental_chat_reactions");
