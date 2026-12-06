import { Types } from "mongoose";
import { Community } from "../src/models/community.model.js";

const baseCommunity = {
  name: "Java Study Circle",
  slug: "java-study-circle",
  category: "SUBJECT",
  owner: new Types.ObjectId()
};

describe("community academic moderation schema", () => {
  it("keeps the optional configuration absent for existing/new communities by default", () => {
    const community = new Community(baseCommunity);
    expect(community.academicModeration).toBeUndefined();
  });

  it("defaults enabled to false when a configuration is explicitly created", () => {
    const community = new Community({
      ...baseCommunity,
      academicModeration: { permittedTopics: [] }
    });
    expect(community.academicModeration?.enabled).toBe(false);
    expect(community.academicModeration?.permittedTopics).toEqual([]);
  });

  it("rejects duplicate topics after trimming and case normalization", () => {
    const community = new Community({
      ...baseCommunity,
      academicModeration: {
        enabled: true,
        subject: "Java",
        permittedTopics: [" JDBC ", "jdbc"]
      }
    });
    const validationError = community.validateSync();
    expect(validationError?.errors["academicModeration.permittedTopics"]?.message)
      .toContain("unique");
  });

  it("enforces bounded subject/topic values in persistence validation", () => {
    const community = new Community({
      ...baseCommunity,
      academicModeration: {
        enabled: true,
        subject: " ",
        permittedTopics: ["x".repeat(61)]
      }
    });
    const validationError = community.validateSync();
    expect(validationError?.errors["academicModeration.subject"]).toBeDefined();
    expect(validationError?.errors["academicModeration.permittedTopics.0"]).toBeDefined();
  });
});
