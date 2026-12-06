import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { communitiesApi } from "../api/communities.api";
import { AcademicModerationSection } from "../components/community/academic-moderation-section";
import type { Community } from "../types/community";
import type { User } from "../types/auth";
import { useAuthStore } from "../store/auth.store";

vi.mock("../api/communities.api", () => ({
  communitiesApi: {
    academicPolicy: vi.fn(),
    academicModerationSettings: vi.fn(),
    updateAcademicModerationSettings: vi.fn()
  }
}));

const community = (overrides: Partial<Community> = {}) => ({
  _id: "community-1",
  name: "Java Study Circle",
  slug: "java-study-circle",
  description: "Java study group",
  category: "PROGRAMMING",
  tags: [],
  visibility: "PUBLIC",
  owner: { _id: "owner-1", fullName: "Owner", rollNumber: "1", profilePicture: "" },
  ownerId: "owner-1",
  moderators: [],
  memberCount: 4,
  extensionPoints: { chatEnabled: true, resourcesEnabled: true, notificationsEnabled: true },
  membershipRole: "MEMBER",
  membershipStatus: "ACTIVE",
  isMember: true,
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
  ...overrides
}) as Community;

function renderSection(targetCommunity = community()) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  });
  return render(
    <QueryClientProvider client={client}>
      <AcademicModerationSection community={targetCommunity} />
    </QueryClientProvider>
  );
}

describe("AcademicModerationSection", () => {
  afterEach(cleanup);

  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({ user: null });
    vi.mocked(communitiesApi.academicPolicy).mockResolvedValue({
      title: "Academic-Only Discussion",
      description: "A server-provided learning policy.",
      enabled: false,
      subject: "",
      permittedTopics: []
    });
    vi.mocked(communitiesApi.academicModerationSettings).mockResolvedValue({
      enabled: false,
      subject: "Java Programming",
      permittedTopics: ["Collections"]
    });
    vi.mocked(communitiesApi.updateAcademicModerationSettings).mockResolvedValue({
      enabled: true,
      subject: "Java Programming",
      permittedTopics: ["Collections"]
    });
  });

  const makeUser = (id: string, role: User["role"]) => ({ _id: id, role } as unknown as User);

  it("renders the server policy and reports disabled settings without claiming enforcement", async () => {
    useAuthStore.setState({ user: makeUser("member-1", "STUDENT") });
    renderSection();
    expect(await screen.findByText("A server-provided learning policy.")).toBeInTheDocument();
    expect(screen.getByText("Academic-only settings are disabled for this Study Circle.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /manage academic settings/i })).not.toBeInTheDocument();
  });

  it("shows editing controls to a platform admin and saves through the settings API", async () => {
    const user = userEvent.setup();
    useAuthStore.setState({ user: makeUser("platform-admin", "ADMIN") });
    renderSection(community({ isMember: false, membershipStatus: null, membershipRole: null }));
    await user.click(await screen.findByRole("button", { name: /manage academic settings/i }));
    const subjectInput = await screen.findByLabelText("Academic subject");
    await user.clear(subjectInput);
    await user.type(subjectInput, "Discrete Mathematics");
    await user.click(screen.getByRole("button", { name: "Save settings" }));

    await waitFor(() => expect(communitiesApi.updateAcademicModerationSettings).toHaveBeenCalledWith(
      "community-1",
      { enabled: false, subject: "Discrete Mathematics", permittedTopics: ["Collections"] }
    ));
    await waitFor(() => expect(communitiesApi.academicPolicy).toHaveBeenCalledTimes(2));
  });

  it("shows settings to an active community-scoped moderator", async () => {
    useAuthStore.setState({ user: makeUser("moderator-1", "STUDENT") });
    renderSection(community({ membershipRole: "MODERATOR", membershipStatus: "ACTIVE" }));
    expect(await screen.findByRole("button", { name: /manage academic settings/i })).toBeInTheDocument();
    await waitFor(() => expect(communitiesApi.academicModerationSettings).toHaveBeenCalledWith("community-1"));
  });

  it("does not grant global moderator settings access", () => {
    useAuthStore.setState({ user: makeUser("global-moderator", "MODERATOR") });
    renderSection(community({ isMember: false, membershipStatus: null, membershipRole: null }));
    expect(screen.queryByRole("button", { name: /manage academic settings/i })).not.toBeInTheDocument();
    expect(communitiesApi.academicModerationSettings).not.toHaveBeenCalled();
  });

  it("preserves form values and shows an error when saving fails", async () => {
    const user = userEvent.setup();
    useAuthStore.setState({ user: makeUser("owner-1", "STUDENT") });
    vi.mocked(communitiesApi.updateAcademicModerationSettings).mockRejectedValueOnce(
      new Error("Save failed")
    );
    renderSection();
    await user.click(await screen.findByRole("button", { name: /manage academic settings/i }));
    const subjectInput = await screen.findByLabelText("Academic subject");
    await user.clear(subjectInput);
    await user.type(subjectInput, "Linear Algebra");
    await user.click(screen.getByRole("button", { name: "Save settings" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Save failed");
    expect(subjectInput).toHaveValue("Linear Algebra");
  });

  it("rejects duplicate topics before making an API request", async () => {
    const user = userEvent.setup();
    useAuthStore.setState({ user: makeUser("owner-1", "STUDENT") });
    renderSection();
    await user.click(await screen.findByRole("button", { name: /manage academic settings/i }));
    const topicInput = await screen.findByLabelText("Permitted topics");
    await user.type(topicInput, " collections ");
    await user.click(screen.getByRole("button", { name: "Add" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("already listed");
    expect(communitiesApi.updateAcademicModerationSettings).not.toHaveBeenCalled();
  });
});
