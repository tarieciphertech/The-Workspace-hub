export class MembershipDeniedError extends Error {
  constructor() {
    super('Active organization membership is required');
    this.name = 'MembershipDeniedError';
  }
}

export async function resolveWorkspaceIdentity(pool, identity) {
  const result = await pool.query(
    'SELECT * FROM workspace_auth.resolve_identity($1, $2)',
    [identity.issuer, identity.subject]
  );

  return result.rows.map((row) => ({
    userId: row.user_id,
    organizationId: row.organization_id,
    organizationSlug: row.organization_slug,
    organizationName: row.organization_name,
    role: row.membership_role
  }));
}

/**
 * Recheck membership and establish transaction-local RLS context before any
 * tenant data query. organizationId is a selector only; the database function
 * authorizes it against the verified issuer and subject.
 */
export async function withTenantTransaction(pool, identity, organizationId, operation, requiredPermission = 'organization.read') {
  const client = await pool.connect();
  let transactionOpen = false;

  try {
    await client.query('BEGIN');
    transactionOpen = true;

    const membershipResult = await client.query(
      'SELECT * FROM workspace_auth.authorize_membership($1, $2, $3)',
      [identity.issuer, identity.subject, organizationId]
    );
    const membership = membershipResult.rows[0];

    if (!membership) {
      throw new MembershipDeniedError();
    }

    await client.query(
      `SELECT set_config('app.user_id', $1, true),
              set_config('app.organization_id', $2, true),
              set_config('app.actor_issuer', $3, true),
              set_config('app.actor_subject', $4, true)`,
      [membership.user_id, membership.organization_id, identity.issuer, identity.subject]
    );

    const permissionResult = await client.query(
      'SELECT workspace_auth.has_current_permission($1) AS allowed',
      [requiredPermission]
    );
    if (permissionResult.rows[0]?.allowed !== true) throw new MembershipDeniedError();

    const result = await operation(client, {
      userId: membership.user_id,
      organizationId: membership.organization_id,
      organizationSlug: membership.organization_slug,
      organizationName: membership.organization_name,
      role: membership.membership_role
    });

    await client.query('COMMIT');
    transactionOpen = false;
    return result;
  } catch (error) {
    if (transactionOpen) {
      await client.query('ROLLBACK').catch(() => {});
    }
    throw error;
  } finally {
    client.release();
  }
}
