import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ userId: null as string | null, role: null as string | null }));
vi.mock("next-auth", () => ({ getServerSession: async () => state.userId ? { user: { id: state.userId } } : null }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(`redirect:${url}`); } }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/db", () => ({ database: {} }));
vi.mock("@/lib/agency-service", () => ({ getAgencyRole: async () => state.role }));
vi.mock("@/lib/issue-service", () => ({ listAgencyIssues: vi.fn().mockResolvedValue({ issues: [], page: 1, hasMore: false }) }));
import AgencyIssuesPage from "@/app/agency/issues/page";
import { listAgencyIssues } from "@/lib/issue-service";

beforeEach(() => { state.userId = null; state.role = null; vi.clearAllMocks(); });
describe("agency issue page role gate", () => {
  it("redirects anonymous, agency admin and non-coordinator before fetching data", async () => {
    await expect(AgencyIssuesPage()).rejects.toThrow("redirect:/login");
    state.userId = "user"; state.role = "agency_admin";
    await expect(AgencyIssuesPage()).rejects.toThrow("redirect:/agency/admin");
    state.role = null;
    await expect(AgencyIssuesPage()).rejects.toThrow("redirect:/");
    expect(listAgencyIssues).not.toHaveBeenCalled();
  });
  it("fetches only for the authenticated coordinator", async () => {
    state.userId = "user"; state.role = "agency_coordinator";
    await AgencyIssuesPage();
    expect(listAgencyIssues).toHaveBeenCalledWith({}, "user");
  });
});
