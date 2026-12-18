export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.5"
  }
  graphql_public: {
    Tables: {
      [_ in never]: never
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      graphql: {
        Args: {
          extensions?: Json
          operationName?: string
          query?: string
          variables?: Json
        }
        Returns: Json
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
  public: {
    Tables: {
      ai_judgments: {
        Row: {
          category: string
          category_correct: string | null
          category_verdict: string | null
          created_at: string
          id: string
          issue_id: string
          judged_at: string
          labeled_at: string | null
          labeled_by: string | null
          last_judged_at: string
          merge_count: number
          model: string | null
          service_id: string
          severity: string
          severity_correct: string | null
          severity_verdict: string | null
          source: string
        }
        Insert: {
          category: string
          category_correct?: string | null
          category_verdict?: string | null
          created_at?: string
          id?: string
          issue_id: string
          judged_at: string
          labeled_at?: string | null
          labeled_by?: string | null
          last_judged_at: string
          merge_count?: number
          model?: string | null
          service_id: string
          severity: string
          severity_correct?: string | null
          severity_verdict?: string | null
          source: string
        }
        Update: {
          category?: string
          category_correct?: string | null
          category_verdict?: string | null
          created_at?: string
          id?: string
          issue_id?: string
          judged_at?: string
          labeled_at?: string | null
          labeled_by?: string | null
          last_judged_at?: string
          merge_count?: number
          model?: string | null
          service_id?: string
          severity?: string
          severity_correct?: string | null
          severity_verdict?: string | null
          source?: string
        }
        Relationships: [
          {
            foreignKeyName: "ai_judgments_issue_id_fkey"
            columns: ["issue_id"]
            isOneToOne: false
            referencedRelation: "issues"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "ai_judgments_service_id_fkey"
            columns: ["service_id"]
            isOneToOne: false
            referencedRelation: "services"
            referencedColumns: ["id"]
          },
        ]
      }
      ai_usage: {
        Row: {
          cost_usd: number | null
          created_at: string
          id: string
          input_tokens: number | null
          model: string | null
          occurred_at: string
          output_tokens: number | null
          service_id: string
          source: string
        }
        Insert: {
          cost_usd?: number | null
          created_at?: string
          id?: string
          input_tokens?: number | null
          model?: string | null
          occurred_at: string
          output_tokens?: number | null
          service_id: string
          source: string
        }
        Update: {
          cost_usd?: number | null
          created_at?: string
          id?: string
          input_tokens?: number | null
          model?: string | null
          occurred_at?: string
          output_tokens?: number | null
          service_id?: string
          source?: string
        }
        Relationships: [
          {
            foreignKeyName: "ai_usage_service_id_fkey"
            columns: ["service_id"]
            isOneToOne: false
            referencedRelation: "services"
            referencedColumns: ["id"]
          },
        ]
      }
      allowed_emails: {
        Row: {
          created_at: string
          email: string
          note: string | null
        }
        Insert: {
          created_at?: string
          email: string
          note?: string | null
        }
        Update: {
          created_at?: string
          email?: string
          note?: string | null
        }
        Relationships: []
      }
      events: {
        Row: {
          created_at: string
          error_type: string
          external_id: string | null
          id: string
          issue_id: string
          level: string
          message: string
          metadata: Json
          occurred_at: string
          service_id: string
          source: string
        }
        Insert: {
          created_at?: string
          error_type: string
          external_id?: string | null
          id?: string
          issue_id: string
          level: string
          message: string
          metadata?: Json
          occurred_at: string
          service_id: string
          source: string
        }
        Update: {
          created_at?: string
          error_type?: string
          external_id?: string | null
          id?: string
          issue_id?: string
          level?: string
          message?: string
          metadata?: Json
          occurred_at?: string
          service_id?: string
          source?: string
        }
        Relationships: [
          {
            foreignKeyName: "events_issue_id_fkey"
            columns: ["issue_id"]
            isOneToOne: false
            referencedRelation: "issues"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "events_service_id_fkey"
            columns: ["service_id"]
            isOneToOne: false
            referencedRelation: "services"
            referencedColumns: ["id"]
          },
        ]
      }
      heartbeats: {
        Row: {
          created_at: string
          enabled: boolean
          grace_seconds: number
          id: string
          interval_seconds: number
          last_run_at: string | null
          last_run_status: string | null
          last_run_summary: string | null
          last_run_url: string | null
          last_success_at: string | null
          name: string
          service_id: string
          updated_at: string
        }
        Insert: {
          created_at?: string
          enabled?: boolean
          grace_seconds?: number
          id?: string
          interval_seconds: number
          last_run_at?: string | null
          last_run_status?: string | null
          last_run_summary?: string | null
          last_run_url?: string | null
          last_success_at?: string | null
          name: string
          service_id: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          enabled?: boolean
          grace_seconds?: number
          id?: string
          interval_seconds?: number
          last_run_at?: string | null
          last_run_status?: string | null
          last_run_summary?: string | null
          last_run_url?: string | null
          last_success_at?: string | null
          name?: string
          service_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "heartbeats_service_id_fkey"
            columns: ["service_id"]
            isOneToOne: false
            referencedRelation: "services"
            referencedColumns: ["id"]
          },
        ]
      }
      issue_comments: {
        Row: {
          author: string
          body: string
          created_at: string
          id: string
          issue_id: string
          kind: string
        }
        Insert: {
          author: string
          body: string
          created_at?: string
          id?: string
          issue_id: string
          kind: string
        }
        Update: {
          author?: string
          body?: string
          created_at?: string
          id?: string
          issue_id?: string
          kind?: string
        }
        Relationships: [
          {
            foreignKeyName: "issue_comments_issue_id_fkey"
            columns: ["issue_id"]
            isOneToOne: false
            referencedRelation: "issues"
            referencedColumns: ["id"]
          },
        ]
      }
      issue_status_events: {
        Row: {
          actor: string | null
          created_at: string
          from_status: string
          id: string
          issue_id: string
          to_status: string
        }
        Insert: {
          actor?: string | null
          created_at?: string
          from_status: string
          id?: string
          issue_id: string
          to_status: string
        }
        Update: {
          actor?: string | null
          created_at?: string
          from_status?: string
          id?: string
          issue_id?: string
          to_status?: string
        }
        Relationships: [
          {
            foreignKeyName: "issue_status_events_issue_id_fkey"
            columns: ["issue_id"]
            isOneToOne: false
            referencedRelation: "issues"
            referencedColumns: ["id"]
          },
        ]
      }
      issues: {
        Row: {
          acknowledged_at: string | null
          acknowledged_by: string | null
          ai_category: string | null
          ai_error: string | null
          ai_fix_pr_url: string | null
          ai_fix_reported_at: string | null
          ai_fix_status: string | null
          ai_fix_summary: string | null
          ai_judged_at: string | null
          ai_model: string | null
          ai_reason: string | null
          ai_severity: string | null
          ai_suggestion: string | null
          count: number
          created_at: string
          error_type: string
          fingerprint: string
          first_seen: string
          id: string
          incident_count: number
          incident_first_seen: string
          last_seen: string
          level: string
          message: string
          reopen_count: number
          resolved_at: string | null
          resolved_by: string | null
          service_id: string
          severity: string
          status: string
          status_changed_by: string | null
          tags: string[]
          updated_at: string
        }
        Insert: {
          acknowledged_at?: string | null
          acknowledged_by?: string | null
          ai_category?: string | null
          ai_error?: string | null
          ai_fix_pr_url?: string | null
          ai_fix_reported_at?: string | null
          ai_fix_status?: string | null
          ai_fix_summary?: string | null
          ai_judged_at?: string | null
          ai_model?: string | null
          ai_reason?: string | null
          ai_severity?: string | null
          ai_suggestion?: string | null
          count?: number
          created_at?: string
          error_type: string
          fingerprint: string
          first_seen: string
          id?: string
          incident_count?: number
          incident_first_seen: string
          last_seen: string
          level: string
          message: string
          reopen_count?: number
          resolved_at?: string | null
          resolved_by?: string | null
          service_id: string
          severity?: string
          status?: string
          status_changed_by?: string | null
          tags?: string[]
          updated_at?: string
        }
        Update: {
          acknowledged_at?: string | null
          acknowledged_by?: string | null
          ai_category?: string | null
          ai_error?: string | null
          ai_fix_pr_url?: string | null
          ai_fix_reported_at?: string | null
          ai_fix_status?: string | null
          ai_fix_summary?: string | null
          ai_judged_at?: string | null
          ai_model?: string | null
          ai_reason?: string | null
          ai_severity?: string | null
          ai_suggestion?: string | null
          count?: number
          created_at?: string
          error_type?: string
          fingerprint?: string
          first_seen?: string
          id?: string
          incident_count?: number
          incident_first_seen?: string
          last_seen?: string
          level?: string
          message?: string
          reopen_count?: number
          resolved_at?: string | null
          resolved_by?: string | null
          service_id?: string
          severity?: string
          status?: string
          status_changed_by?: string | null
          tags?: string[]
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "issues_service_id_fkey"
            columns: ["service_id"]
            isOneToOne: false
            referencedRelation: "services"
            referencedColumns: ["id"]
          },
        ]
      }
      notifications: {
        Row: {
          channel: string
          count_at_send: number
          discord_channel_id: string | null
          discord_message_id: string | null
          fingerprint: string
          id: string
          incident_seq: number
          issue_id: string | null
          kind: string
          payload: Json | null
          sent_at: string
          service_id: string
          severity: string
          status: string
        }
        Insert: {
          channel?: string
          count_at_send: number
          discord_channel_id?: string | null
          discord_message_id?: string | null
          fingerprint: string
          id?: string
          incident_seq?: number
          issue_id?: string | null
          kind?: string
          payload?: Json | null
          sent_at?: string
          service_id: string
          severity: string
          status?: string
        }
        Update: {
          channel?: string
          count_at_send?: number
          discord_channel_id?: string | null
          discord_message_id?: string | null
          fingerprint?: string
          id?: string
          incident_seq?: number
          issue_id?: string | null
          kind?: string
          payload?: Json | null
          sent_at?: string
          service_id?: string
          severity?: string
          status?: string
        }
        Relationships: [
          {
            foreignKeyName: "notifications_issue_id_fkey"
            columns: ["issue_id"]
            isOneToOne: false
            referencedRelation: "issues"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "notifications_service_id_fkey"
            columns: ["service_id"]
            isOneToOne: false
            referencedRelation: "services"
            referencedColumns: ["id"]
          },
        ]
      }
      security_finding_comments: {
        Row: {
          author: string
          body: string
          created_at: string
          finding_id: string
          id: string
          kind: string
        }
        Insert: {
          author: string
          body: string
          created_at?: string
          finding_id: string
          id?: string
          kind: string
        }
        Update: {
          author?: string
          body?: string
          created_at?: string
          finding_id?: string
          id?: string
          kind?: string
        }
        Relationships: [
          {
            foreignKeyName: "security_finding_comments_finding_id_fkey"
            columns: ["finding_id"]
            isOneToOne: false
            referencedRelation: "security_findings"
            referencedColumns: ["id"]
          },
        ]
      }
      security_finding_status_events: {
        Row: {
          actor: string | null
          created_at: string
          finding_id: string
          from_status: string
          id: string
          to_status: string
        }
        Insert: {
          actor?: string | null
          created_at?: string
          finding_id: string
          from_status: string
          id?: string
          to_status: string
        }
        Update: {
          actor?: string | null
          created_at?: string
          finding_id?: string
          from_status?: string
          id?: string
          to_status?: string
        }
        Relationships: [
          {
            foreignKeyName: "security_finding_status_events_finding_id_fkey"
            columns: ["finding_id"]
            isOneToOne: false
            referencedRelation: "security_findings"
            referencedColumns: ["id"]
          },
        ]
      }
      security_findings: {
        Row: {
          check: string
          fingerprint: string
          first_seen_at: string
          id: string
          key_fallback: boolean
          last_seen_at: string
          missed_count: number
          recommendation: string
          reopen_count: number
          service_id: string
          severity: string
          status: string
          status_changed_at: string
          status_changed_by: string | null
          title: string
        }
        Insert: {
          check: string
          fingerprint: string
          first_seen_at: string
          id?: string
          key_fallback?: boolean
          last_seen_at: string
          missed_count?: number
          recommendation: string
          reopen_count?: number
          service_id: string
          severity: string
          status: string
          status_changed_at: string
          status_changed_by?: string | null
          title: string
        }
        Update: {
          check?: string
          fingerprint?: string
          first_seen_at?: string
          id?: string
          key_fallback?: boolean
          last_seen_at?: string
          missed_count?: number
          recommendation?: string
          reopen_count?: number
          service_id?: string
          severity?: string
          status?: string
          status_changed_at?: string
          status_changed_by?: string | null
          title?: string
        }
        Relationships: [
          {
            foreignKeyName: "security_findings_service_id_fkey"
            columns: ["service_id"]
            isOneToOne: false
            referencedRelation: "services"
            referencedColumns: ["id"]
          },
        ]
      }
      security_scans: {
        Row: {
          certs: Json
          checks: Json
          deps: Json | null
          exposure: Json
          findings: Json
          id: string
          inventory: Json | null
          kind: string
          log_volume: Json
          received_at: string
          scanned_at: string
          service_id: string
        }
        Insert: {
          certs?: Json
          checks: Json
          deps?: Json | null
          exposure?: Json
          findings?: Json
          id?: string
          inventory?: Json | null
          kind: string
          log_volume?: Json
          received_at?: string
          scanned_at: string
          service_id: string
        }
        Update: {
          certs?: Json
          checks?: Json
          deps?: Json | null
          exposure?: Json
          findings?: Json
          id?: string
          inventory?: Json | null
          kind?: string
          log_volume?: Json
          received_at?: string
          scanned_at?: string
          service_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "security_scans_service_id_fkey"
            columns: ["service_id"]
            isOneToOne: false
            referencedRelation: "services"
            referencedColumns: ["id"]
          },
        ]
      }
      services: {
        Row: {
          created_at: string
          description: string | null
          discord_webhook_url: string | null
          health_failure_threshold: number
          health_status: string
          health_window_minutes: number
          id: string
          last_poll_at: string | null
          last_poll_healthy: boolean | null
          name: string
          owner_discord_id: string | null
          owner_discord_ids: string[]
          poll_consecutive_failures: number
          poll_cursor: string | null
          poll_error_url: string | null
          poll_expected_status: number
          poll_health_url: string | null
          poll_interval_seconds: number | null
          poll_timeout_ms: number
          updated_at: string
          webhook_secret: string | null
        }
        Insert: {
          created_at?: string
          description?: string | null
          discord_webhook_url?: string | null
          health_failure_threshold?: number
          health_status?: string
          health_window_minutes?: number
          id?: string
          last_poll_at?: string | null
          last_poll_healthy?: boolean | null
          name: string
          owner_discord_id?: string | null
          owner_discord_ids?: string[]
          poll_consecutive_failures?: number
          poll_cursor?: string | null
          poll_error_url?: string | null
          poll_expected_status?: number
          poll_health_url?: string | null
          poll_interval_seconds?: number | null
          poll_timeout_ms?: number
          updated_at?: string
          webhook_secret?: string | null
        }
        Update: {
          created_at?: string
          description?: string | null
          discord_webhook_url?: string | null
          health_failure_threshold?: number
          health_status?: string
          health_window_minutes?: number
          id?: string
          last_poll_at?: string | null
          last_poll_healthy?: boolean | null
          name?: string
          owner_discord_id?: string | null
          owner_discord_ids?: string[]
          poll_consecutive_failures?: number
          poll_cursor?: string | null
          poll_error_url?: string | null
          poll_expected_status?: number
          poll_health_url?: string | null
          poll_interval_seconds?: number | null
          poll_timeout_ms?: number
          updated_at?: string
          webhook_secret?: string | null
        }
        Relationships: []
      }
      triage_rules: {
        Row: {
          created_at: string
          enabled: boolean
          id: string
          match: Json
          priority: number
          service_id: string | null
          severity: string
          tags: string[]
        }
        Insert: {
          created_at?: string
          enabled?: boolean
          id?: string
          match: Json
          priority: number
          service_id?: string | null
          severity: string
          tags?: string[]
        }
        Update: {
          created_at?: string
          enabled?: boolean
          id?: string
          match?: Json
          priority?: number
          service_id?: string | null
          severity?: string
          tags?: string[]
        }
        Relationships: [
          {
            foreignKeyName: "triage_rules_service_id_fkey"
            columns: ["service_id"]
            isOneToOne: false
            referencedRelation: "services"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      before_user_created_hook: { Args: { event: Json }; Returns: Json }
      record_ai_judgment: {
        Args: {
          p_category: string
          p_issue_id: string
          p_judged_at: string
          p_model: string
          p_service_id: string
          p_severity: string
          p_source: string
        }
        Returns: {
          judgment_id: string
          merged: boolean
        }[]
      }
      upsert_issue_with_event: {
        Args: {
          p_error_type: string
          p_external_id: string
          p_fingerprint: string
          p_level: string
          p_message: string
          p_metadata: Json
          p_occurred_at: string
          p_service_id: string
          p_source: string
        }
        Returns: {
          created: boolean
          duplicate: boolean
          issue_id: string
          reopened: boolean
        }[]
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  graphql_public: {
    Enums: {},
  },
  public: {
    Enums: {},
  },
} as const
