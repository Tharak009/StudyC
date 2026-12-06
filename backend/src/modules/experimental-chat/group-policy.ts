import { COMMUNITY_STATUS } from "../../constants/community.js";
import { Community } from "../../models/community.model.js";
import { classifyAcademicMessage } from "../../services/academic-classifier.service.js";
import { ApiError } from "../../utils/api-error.js";
import { experimentalAccessDenied } from "./access.js";

export async function enforceGroupAcademicPolicy(communityId: string, text: string) {
  const community = await Community.findOne({ _id: communityId, status: COMMUNITY_STATUS.ACTIVE, isDeleted: false })
    .select("academicModeration").readConcern("majority").lean().exec();
  if (!community) throw experimentalAccessDenied();
  const policy = community.academicModeration;
  if (policy?.enabled === undefined || policy.enabled === false) return;
  const result = classifyAcademicMessage({ text, configuration: policy, senderKind: "user" });
  if (result.reasonCode === "INVALID_CONFIGURATION" || result.reasonCode === "INCOMPLETE_CONFIGURATION") {
    throw new ApiError(503, "This group cannot accept messages until its academic policy is configured.", [], "ACADEMIC_POLICY_UNAVAILABLE");
  }
  if (result.decision === "BLOCK") {
    throw new ApiError(422, "This message appears off-topic for the group’s academic policy. Edit it and try again.", [], "ACADEMIC_POLICY_BLOCKED");
  }
}
