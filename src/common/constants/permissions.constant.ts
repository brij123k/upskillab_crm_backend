export const PERMISSIONS = {
  ENROLLED_LEADS: {
    MODULE: 'enrolled_leads',
    ACTIONS: {
      READ: 'read',
      READ_ALL: 'read_all',
      UPDATE: 'update',
      ASSIGN: 'assign',
      SYNC: 'sync',
      MANAGE_STAGES: 'manage_stages',
      CALL: 'call',
      /** Everything on the page, for the leads assigned to the user (and their team). */
      FULL_ACCESS: 'full_access',
    },
  },
  LEAD: {
    MODULE: 'leads',
    ACTIONS: {
      CREATE: 'create',
      READ: 'read',
      UPDATE: 'update',
      DELETE: 'delete',
      ASSIGN: 'assign',
      POOLASSIGN:'pool_assign',
      STATUS_CHANGE: 'status_change',
      STAGE_CHANGE: 'stage_change',
      VIEW_HISTORY:'view_history'
    },
  },

  SOURCE_CAMPAIGN: {
    MODULE: 'source_campaigns',
    ACTIONS: {
      CREATE: 'create',
      READ: 'read',
      UPDATE: 'update',
      TOGGLE_STATUS: 'toggle_status',
    },
  },

  USER: {
    MODULE: 'user',
    ACTIONS: {
      CREATE: 'create',
      READ: 'read',
      UPDATE: 'update',
      DELETE: 'delete',
      STATUS: 'status',
      BLOCK: 'block',
      USER_ACTIVITY: 'user_activity',
      /** "HR All Users": the user permissions above apply to every user, not only the user's own team. */
      ALL_USERS: 'all_users',
      /** Run employee onboarding (links, review, approve) and manage every user. */
      ONBOARDING: 'onboarding',
    },
  },

  ROLE: {
    MODULE: 'role',
    ACTIONS: {
      CREATE: 'create',
      READ: 'read',
      UPDATE: 'update',
      DELETE: 'delete',
    },
  },

  DEPARTMENT: {
    MODULE: 'department',
    ACTIONS: {
      CREATE: 'create',
      READ: 'read',
      UPDATE: 'update',
      DELETE: 'delete',
    },
  },
  Calls:{
    MODULE:'call_logs',
    ACTIONS:{
      CREATE:'create',
      READ:'read',
    }
  },
  Meeting:{
    MODULE:'meeting_logs',
    ACTIONS:{
      CREATE:'create',
      READ:'read',
      FEEDBACK:'feedback'
    }
  },
  POOL:{
    MODULE:'pool',
    ACTIONS:{
      CREATE:'create',
      READ:'read',
      UPDATE:'update',
    }
  },
  Orders:{
    MODULE:'orders',
    ACTIONS:{
      CREATE:'create',
      READ:'read',
      UPDATE:'update',
      /** Final (admin) approval. */
      APPROVE:'approve',
      /** First-level approval of orders of the user's team. */
      MANAGER_APPROVE:'manager_approve',
      LOANS:'read_loans',
      SENDREMINDERS:'send_reminders',
      PAYMENTLINKGENERATOR:'payment_link_generator',
      READPAYMENTHISTORY:'read_payment_history',
      // Record a verified payment manually (mark credit paid / add received amount)
      RECORD_PAYMENT:'record_payment',
      // Revert a paid credit / reduce a disbursement / mark a payment refunded
      REVERT_PAYMENT:'revert_payment',
      // Pending-credit report and notification history
      PENDING_CREDITS:'read_pending_credits',
      // All orders access: every order's subscriptions & payment history (Subscriptions page)
      READ_ALL:'read_all',
      // Edit an approved order (restricted fields; gateway-linked data stays locked)
      UPDATE_APPROVED:'update_approved',
      // Punch an order for another counsellor or in the company's name ("Punch this order for")
      CREATE_FOR_OTHERS:'create_for_others',
    }
  },
  LOANPARTNER:{
    MODULE:'loan_partner',
    ACTIONS:{
      CREATE:'create',
      READ:'read',
      UPDATE:'update',
      APPROVE:'approve',
      TOGGLESTATUS:'toggle_status',
    }
  },
  TASK:{
    MODULE:'task',
    ACTIONS:{
      CREATE:'create',
      READ:'read',
      UPDATE:'update',
      CHANGE_STATUS:'change_status',
    }
  },
  ANNOUNCEMENT:{
    MODULE:'announcement',
    ACTIONS:{
      CREATE:'create',
      READ:'read',
    }
  },
  REPORTS:{
    MODULE:'reports',
    ACTIONS:{
      READ:'read',
      EXPORT:'export',
      GENERATE:'generate',
      SHARE:'share',
      SALARY_SHEET:'salary_sheet',
    }
  },
  TARGETS:{
    MODULE:'targets',
    ACTIONS:{
      CREATE:'create',
      READ:'read',
      UPDATE:'update',
      COPY:'copy',
    }
  },
  LEAVE:{
    MODULE:'leave',
    ACTIONS:{
      APPROVE:'approve',
    }
  }
} as const;
