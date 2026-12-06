import { describe, expect, it, vi } from "vitest";
import {
  ACADEMIC_CLASSIFIER_MAX_TEXT_LENGTH,
  classifyAcademicMessage,
  type AcademicClassifierInput,
  type AcademicModerationConfiguration
} from "../src/services/academic-classifier.service.js";

const javaConfig: AcademicModerationConfiguration = {
  enabled: true,
  subject: "Java Programming",
  permittedTopics: ["Collections", "Exception Handling", "Algorithms", "JDBC", "Data Structures"]
};
const mathConfig: AcademicModerationConfiguration = {
  enabled: true,
  subject: "Mathematics",
  permittedTopics: ["Algebra", "Calculus", "Probability"]
};
const classify = (text: unknown, configuration: AcademicModerationConfiguration | null = javaConfig, extra: Partial<AcademicClassifierInput> = {}) =>
  classifyAcademicMessage({ text, configuration, ...extra });

describe("classifyAcademicMessage", () => {
  it("allows messages when configuration is missing or disabled", () => {
    expect(classify("buy now crypto giveaway https://spam.example", null).decision).toBe("ALLOW");
    expect(classify("unrelated", { enabled: false, subject: "Java", permittedTopics: [] }).decision).toBe("ALLOW");
    expect(classify("unrelated", {}).decision).toBe("ALLOW");
  });

  it("uses configured subject and permitted topics as primary scope", () => {
    expect(classify("How do I handle Java exceptions?").decision).toBe("ALLOW");
    expect(classify("How do I use JDBC transactions?").decision).toBe("ALLOW");
    expect(classify("How do I use JDBC transactions?", { ...javaConfig, subject: "Mathematics", permittedTopics: [] }).decision).toBe("WARN_ALLOW");
    expect(classify("How do I solve an integral?", mathConfig).decision).toBe("WARN_ALLOW");
  });

  it("treats enabled but incomplete configuration conservatively", () => {
    const result = classify("Buy now, free money! https://spam.example", { enabled: true, permittedTopics: [] });
    expect(result).toMatchObject({ decision: "WARN_ALLOW", reasonCode: "INCOMPLETE_CONFIGURATION" });
  });

  it("allows scoped learning, debugging, algorithms, math, and relevant resources", () => {
    const cases: Array<[string, AcademicModerationConfiguration]> = [
      ["How do I handle Java exceptions?", javaConfig],
      ["Can someone explain Java Collections?", javaConfig],
      ["In Java, why does this fail?\n```java\nlist.removeIf(x -> x == null);\n```", javaConfig],
      ["How can algorithms use a hash map to implement a graph adjacency list?", { ...javaConfig, subject: "Algorithms", permittedTopics: ["Data Structures"] }],
      ["For x^2 + 2x = 0, how do I solve for x?", mathConfig],
      ["Can someone explain Java Collections using this documentation? https://docs.example/java", javaConfig]
    ];
    for (const [text, config] of cases) expect(classify(text, config).decision).toBe("ALLOW");
  });

  it("does not block greetings, acknowledgements, short questions, or context-poor follow-ups", () => {
    expect(classify("Hello!").decision).toBe("ALLOW");
    expect(classify("Thanks!").decision).toBe("ALLOW");
    expect(classify("Why?").decision).toBe("WARN_ALLOW");
    expect(classify("Can you explain the second point?").decision).toBe("WARN_ALLOW");
    expect(classify("Can you explain the second point?", javaConfig, {
      trustedRecentMessages: ["How do Java Collections handle iteration?"]
    }).decision).toBe("ALLOW");
    expect(classify("Anyone know about Zorvex?").decision).toBe("WARN_ALLOW");
  });

  it("keeps mixed academic messages, questions, and brief replies conservative", () => {
    expect(classify("How do I use Java HashMap? Also anyone going to a movie later?").decision).toBe("ALLOW");
    expect(classify("Anyone want to talk about weekend plans?").decision).toBe("WARN_ALLOW");
    expect(classify("bro").decision).toBe("WARN_ALLOW");
  });

  it("blocks clearly unrelated statements and clear promotions while ignoring academic bait words", () => {
    expect(classify("Huge crypto giveaway with guaranteed profit. Click here to join now https://spam.example").decision).toBe("BLOCK");
    expect(classify("Learn Java: 80% discount, buy now. Click here https://spam.example").decision).toBe("BLOCK");
    expect(classify("Let's watch a movie!").decision).toBe("BLOCK");
    expect(classify("Java documentation is available here https://docs.example/java").decision).toBe("ALLOW");
    expect(classify("How do I use Java Collections? Also buy now, guaranteed profit https://spam.example").decision).toBe("WARN_ALLOW");
    expect(classify("What a weird day, bro").decision).toBe("BLOCK");
  });

  it("preserves code operators and mathematical notation as supporting evidence", () => {
    expect(classify("In Java, why does x != null && x.size() > 0 fail?").decision).toBe("ALLOW");
    expect(classify("For x^2 + 2x = 0, how do I solve it?", mathConfig).decision).toBe("ALLOW");
    expect(classify("¿Cómo se resuelve esta integral ∫x dx?", mathConfig).decision).not.toBe("BLOCK");
  });

  it("does not classify a URL alone as academic or promotional", () => {
    expect(classify("https://example.com").decision).toBe("WARN_ALLOW");
  });

  it("represents empty, malformed, and oversized text as uncertain input", () => {
    expect(classify("")).toMatchObject({ decision: "WARN_ALLOW", inputStatus: "INVALID", reasonCode: "EMPTY_MESSAGE" });
    expect(classify({ text: "not text" })).toMatchObject({ decision: "WARN_ALLOW", inputStatus: "INVALID", reasonCode: "INVALID_TEXT" });
    expect(classify("x".repeat(ACADEMIC_CLASSIFIER_MAX_TEXT_LENGTH + 1))).toMatchObject({
      decision: "WARN_ALLOW", inputStatus: "INVALID", reasonCode: "MESSAGE_TOO_LARGE"
    });
  });

  it("handles malformed context and adversarial punctuation within bounded work", () => {
    expect(() => classify("Why?", javaConfig, { trustedRecentMessages: [null, 5, "x".repeat(2_000)] })).not.toThrow();
    expect(classify("??? !!! ...".repeat(300)).decision).toBe("WARN_ALLOW");
    expect(classify(`How   do\nI\tuse   Java   Collections?`).decision).toBe("ALLOW");
  });

  it("is deterministic, does not consume client configuration fields, and has no logging side effects", () => {
    const spy = vi.spyOn(console, "log");
    const input = {
      text: "How do I get free crypto?",
      configuration: javaConfig,
      subject: "Crypto Trading",
      permittedTopics: ["Investments"],
      enabled: true
    } as unknown as AcademicClassifierInput;
    const first = classifyAcademicMessage(input);
    expect(classifyAcademicMessage(input)).toEqual(first);
    expect(first.decision).toBe("WARN_ALLOW");
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("keeps WARN_ALLOW distinct from BLOCK and disabled settings cannot block", () => {
    expect(classify("Why?").decision).toBe("WARN_ALLOW");
    expect(classify("Why?").decision).not.toBe("BLOCK");
    expect(classify("crypto giveaway click now https://spam.example", { enabled: false }).decision).toBe("ALLOW");
  });
});
