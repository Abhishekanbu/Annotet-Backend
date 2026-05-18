import { PostgresBaseClient } from "./PostgresBaseClient";
import { Pool, type PoolClient } from "pg";

export interface UserGroupData {
  id: string;
  group_name: string;
  allowed_tool_servers: string[];
  group_active: boolean;
  created_at?: Date;
  last_updated_at: Date;
}

export class PostgresUserRoleClient extends PostgresBaseClient {
  private tableName: string;

  constructor(tableName: string) {
    super();
    this.tableName = this.validateTableName(tableName);
    console.log(
      "PostgresUserRoleClient initialized for table:",
      this.tableName,
    );
  }

  async getListOfTools(user_role: string): Promise<UserGroupData[] | null> {
    const query = `
            SELECT * FROM ${this.tableName}
            WHERE group_name = $1 AND group_active = TRUE;
        `;
    const values = [user_role];

    const pool = await this.getPGPool();
    const client = await pool.connect();
    try {
      const result = await client.query(query, values);
      if (result.rows.length === 0) {
        return null;
      }
      console.log("=> Retrieved roles: ", result.rows);
      return result.rows;
    } catch (error) {
      console.error("Error retrieving roles", error);
      throw error;
    } finally {
      client.release();
    }
  }
}
