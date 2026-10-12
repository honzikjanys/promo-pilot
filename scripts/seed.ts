import { hash } from "bcryptjs";
import { Pool } from "pg";

const demoPassword = "DemoPromo-2026!";
const passwordHash = await hash(demoPassword, 12);
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const clients = [
  { slug: "demo-northstar", organization: "Northstar Foods s.r.o.", workspace: "Northstar Foods", email: "kam@northstar.local", name: "Alex Novotny", code: "NS-DEMO-001" },
  { slug: "demo-morning", organization: "Morning Market a.s.", workspace: "Morning Market", email: "kam@morning.local", name: "Dana Svobodova", code: "MM-DEMO-001" },
];

try {
  for (const client of clients) {
    const connection = await pool.connect();
    try {
      await connection.query("BEGIN");
      const workspaceResult = await connection.query<{ id: string; organization_id: string }>(
        "SELECT id, organization_id FROM client_workspaces WHERE slug = $1",
        [client.slug],
      );
      let workspaceId = workspaceResult.rows[0]?.id;
      if (!workspaceId) {
        const organizationResult = await connection.query<{ id: string }>(
          "INSERT INTO organizations (name) VALUES ($1) RETURNING id",
          [client.organization],
        );
        const createdWorkspace = await connection.query<{ id: string }>(
          `INSERT INTO client_workspaces (organization_id, name, slug)
           VALUES ($1, $2, $3) RETURNING id`,
          [organizationResult.rows[0].id, client.workspace, client.slug],
        );
        workspaceId = createdWorkspace.rows[0].id;
      }

      const userResult = await connection.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, display_name)
         VALUES ($1, $2, $3)
         ON CONFLICT (email) DO UPDATE
           SET password_hash = EXCLUDED.password_hash,
               display_name = EXCLUDED.display_name
         RETURNING id`,
        [client.email, passwordHash, client.name],
      );
      await connection.query(
        `INSERT INTO memberships (user_id, workspace_id, role)
         VALUES ($1, $2, 'requester')
         ON CONFLICT (user_id, workspace_id) DO UPDATE SET role = EXCLUDED.role`,
        [userResult.rows[0].id, workspaceId],
      );
      const promotion = await connection.query<{ id: string }>(
        `INSERT INTO promotions (workspace_id, promotion_code, created_by)
         VALUES ($1, $2, $3)
         ON CONFLICT (workspace_id, promotion_code) DO NOTHING
         RETURNING id`,
        [workspaceId, client.code, userResult.rows[0].id],
      );
      if (promotion.rows[0]) {
        const snapshot = {
          schemaVersion: 1,
          code: client.code,
          title: `Ukazkova akce ${client.workspace}`,
          productName: "Kava 250 g",
          type: "CDU",
          startDate: "2026-11-02",
          endDate: "2026-11-15",
        };
        const { createHash } = await import("node:crypto");
        const contentHash = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
        const revision = await connection.query<{ id: string }>(
          `INSERT INTO promotion_revisions
             (promotion_id, workspace_id, revision_no, title, product_name,
              promotion_type, start_date, end_date, snapshot, content_hash, created_by)
           VALUES ($1, $2, 1, $3, $4, $5, $6::date, $7::date, $8::jsonb, $9, $10)
           RETURNING id`,
          [promotion.rows[0].id, workspaceId, snapshot.title, snapshot.productName,
            snapshot.type, snapshot.startDate, snapshot.endDate,
            JSON.stringify(snapshot), contentHash, userResult.rows[0].id],
        );
        await connection.query(
          "UPDATE promotions SET current_revision_id = $1 WHERE id = $2",
          [revision.rows[0].id, promotion.rows[0].id],
        );
      }
      await connection.query("COMMIT");
    } catch (error) {
      await connection.query("ROLLBACK");
      throw error;
    } finally {
      connection.release();
    }
  }
  console.log("Vytvořen syntetický seed dvou izolovaných klientských workspace.");
  console.log(`Pouze pro lokální vývoj: ${clients.map((client) => client.email).join(", ")} / ${demoPassword}`);
  console.log("Demo heslo nikdy nepoužívejte pro nasazení.");
} finally {
  await pool.end();
}