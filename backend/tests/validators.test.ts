import { registerSchema } from "../src/validators/auth.validator.js";
import { updateProfileSchema } from "../src/validators/user.validator.js";
import { updateAcademicModerationSchema } from "../src/validators/community.validator.js";
describe("request validation", () => {
  it("requires a strong registration password", () => {
    const parsed = registerSchema.safeParse({
      body: {
        fullName: "Student Name",
        rollNumber: "A-1",
        department: "Science",
        academicYear: 1,
        email: "student@college.edu",
        password: "password"
      }
    });

    expect(parsed.success).toBe(false);
  });

  it("deduplicates profile interests", () => {
    const parsed = updateProfileSchema.parse({
      body: { interests: ["React", "React", "Systems"] }
    });

    expect(parsed.body.interests).toEqual(["React", "Systems"]);
  });

  it("normalizes and deduplicates academic topics case-insensitively", () => {
    const parsed = updateAcademicModerationSchema.parse({
      params: { id: "507f1f77bcf86cd799439011" },
      body: { enabled: false, subject: "  Java Programming ", permittedTopics: [" JDBC ", "jdbc", "Collections"] }
    });
    expect(parsed.body).toEqual({
      enabled: false,
      subject: "Java Programming",
      permittedTopics: ["JDBC", "Collections"]
    });
  });

  it("rejects invalid IDs, empty settings, unexpected fields, and unsupported values", () => {
    const validId = "507f1f77bcf86cd799439011";
    expect(updateAcademicModerationSchema.safeParse({ params: { id: "bad" }, body: { enabled: true } }).success).toBe(false);
    expect(updateAcademicModerationSchema.safeParse({ params: { id: validId }, body: {} }).success).toBe(false);
    expect(updateAcademicModerationSchema.safeParse({ params: { id: validId }, body: { enabled: "true" } }).success).toBe(false);
    expect(updateAcademicModerationSchema.safeParse({ params: { id: validId }, body: { enabled: true, role: "ADMIN" } }).success).toBe(false);
    expect(updateAcademicModerationSchema.safeParse({ params: { id: validId }, body: { subject: "x".repeat(121) } }).success).toBe(false);
    expect(updateAcademicModerationSchema.safeParse({ params: { id: validId }, body: { permittedTopics: Array(21).fill("topic") } }).success).toBe(false);
    expect(updateAcademicModerationSchema.safeParse({ params: { id: validId }, body: { permittedTopics: [" "] } }).success).toBe(false);
  });
});
