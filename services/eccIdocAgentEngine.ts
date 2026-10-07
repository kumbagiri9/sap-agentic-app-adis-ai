import {
  IDoc,
  IDocSegment,
  IDocStatus,
  SapEccIdocAgentAction,
  SapEccIdocFailureCategory,
  SapEccIdocFilterCriteria,
  SapEccIdocBusinessRelation,
  SapEccIdocRootCauseAnalysis,
  SapEccIdocExplanationResult,
  SapEccIdocReprocessWorkflowStep,
  SapEccIdocReprocessWorkflowResult,
  SapEccIdocAgentExecutionResult
} from '../types';
import { sapEccTableGateway } from './eccTableGateway';

/**
 * SAP ECC IDoc Agent Engine
 * Core intelligent agent for IDoc discovery, error explanation, business document correlation,
 * root cause diagnosis, and 6-step controlled reprocessing.
 * 
 * Target Objects:
 * - EDIDC: IDoc Control Record
 * - EDIDS: IDoc Status Record
 * - EDID4: IDoc Data Record
 */
export class EccIdocAgentEngine {
  private static instance: EccIdocAgentEngine;

  private constructor() {}

  public static getInstance(): EccIdocAgentEngine {
    if (!EccIdocAgentEngine.instance) {
      EccIdocAgentEngine.instance = new EccIdocAgentEngine();
    }
    return EccIdocAgentEngine.instance;
  }

  /**
   * Retrieve all IDocs directly from live EDIDC / EDIDS / EDID4 tables
   */
  public getLiveIdocs(client: string = '800', filter: { status?: string; messageType?: string; idocNumber?: string } = {}): IDoc[] {
    const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
    // Filters run in SAP (RFC_READ_TABLE OPTIONS) so they cover every IDoc, not only the first page.
    const where: string[] = [];
    const status = (filter.status || '').trim();
    const mestyp = (filter.messageType || '').trim().toUpperCase();
    const docnum = (filter.idocNumber || '').replace(/\D/g, '');
    if (/^\d{1,2}$/.test(status)) where.push(`STATUS = ${lit(status.padStart(2, '0'))}`);
    if (/^[A-Z0-9_/]{1,30}$/.test(mestyp) && mestyp !== 'ALL') where.push(`${where.length ? 'AND ' : ''}MESTYP LIKE ${lit(`%${mestyp}%`)}`);
    if (docnum) where.push(`${where.length ? 'AND ' : ''}DOCNUM = ${lit(docnum.padStart(16, '0'))}`);

    // Field projection is required: all EDIDC/EDIDS/EDID4 fields overflow RFC_READ_TABLE's row buffer.
    const edidcRes = sapEccTableGateway.readTable({
      tableName: 'EDIDC',
      fields: ['DOCNUM', 'STATUS', 'DIRECT', 'RCVPRN', 'SNDPRN', 'RCVPRT', 'SNDPRT', 'RCVPOR', 'SNDPOR', 'MESTYP', 'CIMTYP', 'CREDAT', 'CRETIM'],
      filters: where,
      client,
      row_limit: 1000
    });
    const edidcRows: any[] = (edidcRes.dataRows || edidcRes.rows || [])
      .sort((a: any, b: any) => `${b.CREDAT}${b.CRETIM}`.localeCompare(`${a.CREDAT}${a.CRETIM}`));

    // Status history for the newest 200 IDocs (IN lists wrapped to 72-character OPTIONS lines); the rest show the TEDS2 status text.
    const docnums = [...new Set(edidcRows.map(r => String(r.DOCNUM || '').trim()).filter(Boolean))].slice(0, 200);
    const readFor = (tableName: string, fields: string[]) => {
      const rows: any[] = [];
      for (let i = 0; i < docnums.length; i += 300) {
        const chunk = docnums.slice(i, i + 300).map(lit);
        const lines = ['DOCNUM IN ('];
        for (let j = 0; j < chunk.length; j += 3) lines.push(chunk.slice(j, j + 3).join(' , ') + (j + 3 < chunk.length ? ' ,' : ' )'));
        for (let skip = 0; skip < 20000; skip += 1000) {
          const res = sapEccTableGateway.readTable({ tableName, fields, filters: lines, client, row_limit: 1000, offset: skip });
          const page = res.dataRows || res.rows || [];
          rows.push(...page);
          if (page.length < 1000) break;
        }
      }
      return rows;
    };
    const edidsRows = readFor('EDIDS', ['DOCNUM', 'COUNTR', 'STATUS', 'STATXT', 'LOGDAT', 'LOGTIM', 'UNAME', 'STAMID', 'STAMNO', 'STAPA1', 'STAPA2', 'STAPA3', 'STAPA4', 'REPID']);
    // Segment names/levels only for small result sets (SDATA itself exceeds the RFC_READ_TABLE row buffer).
    const edid4Rows = docnums.length <= 50 ? readFor('EDID4', ['DOCNUM', 'SEGNAM', 'HLEVEL']) : [];

    const idocs: IDoc[] = [];
    for (const ctrl of edidcRows) {
      const docnum = String(ctrl.DOCNUM || '').trim();
      const paddedId = docnum.padStart(16, '0');
      const statusRecords = edidsRows
        .filter((s: any) => String(s.DOCNUM || '').trim() === docnum)
        .sort((a: any, b: any) => Number(a.COUNTR || 0) - Number(b.COUNTR || 0));
      const dataRecords = edid4Rows.filter((d: any) => String(d.DOCNUM || '').trim() === docnum);

      const statuses: IDocStatus[] = statusRecords.map((s: any) => {
        const params = [s.STAPA1, s.STAPA2, s.STAPA3, s.STAPA4].map(p => String(p || '').trim());
        // STATXT holds SAP's message with & / &1..&4 placeholders for STAPA1..4.
        let n = 0;
        const text = String(s.STATXT || '').replace(/&(\d)?/g, (_m: string, d?: string) => params[d ? Number(d) - 1 : n++] ?? '').replace(/\s+/g, ' ').trim();
        return {
          status: String(s.STATUS || ''),
          description: text,
          timestamp: `${s.LOGDAT || ''} ${s.LOGTIM || ''}`.trim(),
          userId: String(s.UNAME || ''),
          messageCode: s.STAMID ? String(s.STAMID).trim() : undefined,
          messageNum: s.STAMNO ? String(s.STAMNO).trim() : undefined,
          params: params.filter(Boolean),
          program: String(s.REPID || '').trim(),
          counter: String(s.COUNTR || '').trim()
        } as IDocStatus;
      });

      const segments: IDocSegment[] = dataRecords.map((d: any) => ({
        name: String(d.SEGNAM || ''),
        fields: {},
        hierarchy: Number(d.HLEVEL || 0)
      }));

      // EDIDC.STATUS is SAP's current status of the IDoc.
      const latestStatus = String(ctrl.STATUS || statuses[statuses.length - 1]?.status || '');
      // SAP logs the cause first, then follow-up lines (e.g. "Termination point..."), in the latest block of the current status.
      const block: IDocStatus[] = [];
      for (let k = statuses.length - 1; k >= 0 && statuses[k].status === latestStatus; k--) block.unshift(statuses[k]);
      const causeText = block.map(b => b.description).filter(Boolean).join(' | ');

      const outbound = ctrl.DIRECT === '1';
      const partnerNum = outbound ? (ctrl.RCVPRN || ctrl.SNDPRN || '') : (ctrl.SNDPRN || ctrl.RCVPRN || '');
      const partnerType = outbound ? (ctrl.RCVPRT || ctrl.SNDPRT || '') : (ctrl.SNDPRT || ctrl.RCVPRT || '');
      const portUsed = String(outbound ? (ctrl.RCVPOR || ctrl.SNDPOR || '') : (ctrl.SNDPOR || ctrl.RCVPOR || ''));
      const created = `${ctrl.CREDAT || ''} ${ctrl.CRETIM || ''}`.trim();

      idocs.push({
        id: paddedId,
        type: String(ctrl.MESTYP || ''),
        direction: outbound ? 'Outbound' : 'Inbound',
        currentStatus: latestStatus,
        partner: [partnerType, partnerNum].filter(Boolean).join(' / '),
        partnerType: String(partnerType),
        date: String(ctrl.CREDAT || ''),
        time: String(ctrl.CRETIM || ''),
        segments,
        statuses,
        basicType: '',
        extension: String(ctrl.CIMTYP || ''),
        messageType: String(ctrl.MESTYP || ''),
        port: portUsed,
        totalDataRecords: segments.length,
        createdDateTime: created,
        lastUpdatedDateTime: statuses[statuses.length - 1]?.timestamp || created,
        errorMessage: (causeText || this.statusDescription(latestStatus)) || undefined
      });
    }

    return idocs;
  }

  /**
   * 1. Find Failed IDocs
   */
  public findFailedIdocs(criteria?: SapEccIdocFilterCriteria): SapEccIdocAgentExecutionResult {
    const startTime = performance.now();
    const client = criteria?.client || '800';
    const exactStatus = criteria?.status || ({ STATUS_51: '51', STATUS_02: '02', STATUS_53: '53' } as Record<string, string>)[String(criteria?.statusCategory || '')] || '';
    const allIdocs = this.getLiveIdocs(client, { status: exactStatus, messageType: criteria?.messageType, idocNumber: criteria?.searchIdocNumber });

    const errorStatuses = ['51', '02', '56', '60', '61', '63', '65', '68', '69', '04', '05', '11', '25', '26', '29'];

    const filtered = allIdocs.filter(idoc => {
      // Must be error status unless specifically queried
      if (criteria?.status) {
        if (idoc.currentStatus !== criteria.status) return false;
      } else if (criteria?.statusCategory === 'STATUS_51') {
        if (idoc.currentStatus !== '51') return false;
      } else if (criteria?.statusCategory === 'STATUS_02') {
        if (idoc.currentStatus !== '02') return false;
      } else if (criteria?.statusCategory === 'STATUS_53') {
        if (idoc.currentStatus !== '53') return false;
      } else if (criteria?.statusCategory !== 'ALL') {
        if (!errorStatuses.includes(idoc.currentStatus)) return false;
      }

      if (criteria?.messageType && !idoc.type.toUpperCase().includes(criteria.messageType.toUpperCase())) {
        return false;
      }

      if (criteria?.partner && !idoc.partner.toUpperCase().includes(criteria.partner.toUpperCase())) {
        return false;
      }

      if (criteria?.direction && criteria.direction !== 'ALL' && idoc.direction !== criteria.direction) {
        return false;
      }

      if (criteria?.searchIdocNumber) {
        const cleanSearch = criteria.searchIdocNumber.replace(/^0+/, '').trim();
        const cleanId = idoc.id.replace(/^0+/, '').trim();
        if (!cleanId.includes(cleanSearch) && !idoc.id.includes(criteria.searchIdocNumber)) {
          return false;
        }
      }

      return true;
    });

    const executionDurationMs = Math.round(performance.now() - startTime);

    return {
      action: 'FIND_FAILED',
      timestamp: new Date().toISOString(),
      totalCount: filtered.length,
      filteredIdocs: filtered,
      liveDataTrace: {
        tablesQueried: ['EDIDC', 'EDIDS', 'EDID4'],
        recordsEvaluated: allIdocs.length,
        sapSystem: 'S/4HANA ECC Client ' + client,
        client,
        executionDurationMs
      }
    };
  }

  /**
   * 2. Show Status 51 IDocs
   */
  public getStatus51Idocs(criteria?: Omit<SapEccIdocFilterCriteria, 'status' | 'statusCategory'>): SapEccIdocAgentExecutionResult {
    return this.findFailedIdocs({
      ...criteria,
      statusCategory: 'STATUS_51'
    });
  }

  /**
   * 3. Explain IDoc Errors
   */
  public explainIdocError(idocNumber: string, client: string = '800'): SapEccIdocAgentExecutionResult {
    const startTime = performance.now();
    const allIdocs = this.getLiveIdocs(client, { idocNumber });
    const cleanSearch = idocNumber.replace(/^0+/, '').trim();
    const idoc = allIdocs.find(i => i.id.replace(/^0+/, '').trim() === cleanSearch || i.id === idocNumber);

    if (!idoc) {
      return {
        action: 'EXPLAIN_ERROR',
        timestamp: new Date().toISOString(),
        totalCount: 0,
        filteredIdocs: [],
        liveDataTrace: {
          tablesQueried: ['EDIDC', 'EDIDS', 'EDID4'],
          recordsEvaluated: allIdocs.length,
          sapSystem: 'S/4HANA ECC Client ' + client,
          client,
          executionDurationMs: Math.round(performance.now() - startTime)
        }
      };
    }

    const explanation = this.generateExplanation(idoc);
    const rootCause = this.analyzeRootCause(idoc);
    const businessRelation = this.determineBusinessRelation(idoc);

    return {
      action: 'EXPLAIN_ERROR',
      timestamp: new Date().toISOString(),
      totalCount: 1,
      filteredIdocs: [idoc],
      selectedIdocDetail: idoc,
      explanation,
      rootCause,
      businessRelation,
      liveDataTrace: {
        tablesQueried: ['EDIDC', 'EDIDS', 'TEDS2', 'T100'],
        recordsEvaluated: 1,
        sapSystem: 'S/4HANA ECC Client ' + client,
        client,
        executionDurationMs: Math.round(performance.now() - startTime)
      }
    };
  }

  /**
   * 4. Relate IDoc to Business Document
   */
  public relateIdocToBusinessDocument(idocNumber: string, client: string = '800'): SapEccIdocAgentExecutionResult {
    const startTime = performance.now();
    const allIdocs = this.getLiveIdocs(client, { idocNumber });
    const cleanSearch = idocNumber.replace(/^0+/, '').trim();
    const idoc = allIdocs.find(i => i.id.replace(/^0+/, '').trim() === cleanSearch || i.id === idocNumber);

    if (!idoc) {
      return {
        action: 'RELATE_DOCUMENT',
        timestamp: new Date().toISOString(),
        totalCount: 0,
        filteredIdocs: [],
        liveDataTrace: {
          tablesQueried: ['EDIDC', 'EDIDS', 'EDID4'],
          recordsEvaluated: allIdocs.length,
          sapSystem: 'S/4HANA ECC Client ' + client,
          client,
          executionDurationMs: Math.round(performance.now() - startTime)
        }
      };
    }

    const businessRelation = this.determineBusinessRelation(idoc);
    const rootCause = this.analyzeRootCause(idoc);

    return {
      action: 'RELATE_DOCUMENT',
      timestamp: new Date().toISOString(),
      totalCount: 1,
      filteredIdocs: [idoc],
      selectedIdocDetail: idoc,
      businessRelation,
      rootCause,
      liveDataTrace: {
        tablesQueried: ['EDIDC', 'EDIDS', ...(businessRelation.linkedTables.map(t => t.tableName))],
        recordsEvaluated: 1,
        sapSystem: 'S/4HANA ECC Client ' + client,
        client,
        executionDurationMs: Math.round(performance.now() - startTime)
      }
    };
  }

  /**
   * 5. Determine Root Cause
   */
  public determineRootCause(idocNumber: string, client: string = '800'): SapEccIdocAgentExecutionResult {
    const startTime = performance.now();
    const allIdocs = this.getLiveIdocs(client, { idocNumber });
    const cleanSearch = idocNumber.replace(/^0+/, '').trim();
    const idoc = allIdocs.find(i => i.id.replace(/^0+/, '').trim() === cleanSearch || i.id === idocNumber);

    if (!idoc) {
      return {
        action: 'DETERMINE_ROOT_CAUSE',
        timestamp: new Date().toISOString(),
        totalCount: 0,
        filteredIdocs: [],
        liveDataTrace: {
          tablesQueried: ['EDIDC', 'EDIDS', 'EDID4'],
          recordsEvaluated: allIdocs.length,
          sapSystem: 'S/4HANA ECC Client ' + client,
          client,
          executionDurationMs: Math.round(performance.now() - startTime)
        }
      };
    }

    const rootCause = this.analyzeRootCause(idoc);
    const explanation = this.generateExplanation(idoc);
    const businessRelation = this.determineBusinessRelation(idoc);

    return {
      action: 'DETERMINE_ROOT_CAUSE',
      timestamp: new Date().toISOString(),
      totalCount: 1,
      filteredIdocs: [idoc],
      selectedIdocDetail: idoc,
      rootCause,
      explanation,
      businessRelation,
      liveDataTrace: {
        tablesQueried: ['EDIDC', 'EDIDS', 'TEDS2', 'T100'],
        recordsEvaluated: 1,
        sapSystem: 'S/4HANA ECC Client ' + client,
        client,
        executionDurationMs: Math.round(performance.now() - startTime)
      }
    };
  }

  /**
   * 6. Reprocess Approved IDocs (Full 6-Step Workflow Execution)
   * 
   * Steps:
   * 1. Discover appropriate supported process (e.g. RBDMANI2 / RBDAPP01 / BD87)
   * 2. Validate current status (EDIDC/EDIDS check)
   * 3. Identify root cause
   * 4. Require approval when configured (HITL policy)
   * 5. Reprocess (execute live trigger)
   * 6. Verify new status (authoritative read-back)
   */
  public async reprocessApprovedIdoc(
    idocNumber: string,
    options?: {
      approvalToken?: string;
      approverEmail?: string;
      client?: string;
      bypassApproval?: boolean;
      autoFixPreReqs?: boolean;
    }
  ): Promise<SapEccIdocAgentExecutionResult> {
    const startTime = performance.now();
    const client = options?.client || '800';
    const userEmail = options?.approverEmail || 'controller.edi@enterprise.sap';
    const cleanSearch = idocNumber.replace(/^0+/, '').trim();
    const allIdocs = this.getLiveIdocs(client, { idocNumber });
    const idoc = allIdocs.find(i => i.id.replace(/^0+/, '').trim() === cleanSearch || i.id === idocNumber);

    if (!idoc) {
      return {
        action: 'REPROCESS_WORKFLOW',
        timestamp: new Date().toISOString(),
        totalCount: 0,
        filteredIdocs: [],
        liveDataTrace: {
          tablesQueried: ['EDIDC', 'EDIDS'],
          recordsEvaluated: 0,
          sapSystem: 'S/4HANA ECC Client ' + client,
          client,
          executionDurationMs: Math.round(performance.now() - startTime)
        }
      };
    }

    // The ECC connection is read-only (RFC_READ_TABLE): no reprocessing is executed or simulated.
    return {
      action: 'REPROCESS_WORKFLOW',
      timestamp: new Date().toISOString(),
      totalCount: 1,
      filteredIdocs: [idoc],
      selectedIdocDetail: idoc,
      rootCause: this.analyzeRootCause(idoc),
      explanation: this.generateExplanation(idoc),
      message: `IDoc ${idoc.id} was not reprocessed: this app reads ECC read-only. Reprocess it in SAP with BD87 (or program RBDMANI2), then ask again to see its new live status.`,
      liveDataTrace: {
        tablesQueried: ['EDIDC', 'EDIDS', 'TEDS2'],
        recordsEvaluated: 1,
        sapSystem: 'SAP ECC client ' + client,
        client,
        executionDurationMs: Math.round(performance.now() - startTime)
      }
    } as any;
  }

  // ==========================================================================
  // HELPER ENGINES
  // ==========================================================================

  private discoverSupportedProcess(idoc: IDoc): { program: string; tcode: string; description: string } {
    if (idoc.direction === 'Outbound') {
      return {
        program: 'RSEOUT00',
        tcode: 'WE14',
        description: 'Standard Outbound IDoc Dispatch Program (Port Transmission)'
      };
    }

    const type = (idoc.messageType || idoc.type || '').toUpperCase();
    if (type.includes('ORDERS') || type.includes('ORDRSP')) {
      return {
        program: 'RBDAPP01',
        tcode: 'BD87',
        description: 'Inbound EDI Sales Order Processing Report'
      };
    }

    if (type.includes('INTERNAL_ORDER') || type.includes('CO')) {
      return {
        program: 'RBDMANI2',
        tcode: 'BD87',
        description: 'Inbound Internal Order / Costing Document Posting Report'
      };
    }

    if (type.includes('DESADV') || type.includes('DELVRY')) {
      return {
        program: 'RBDAPP01',
        tcode: 'BD87',
        description: 'Inbound Shipping Notification / Goods Receipt Report'
      };
    }

    if (type.includes('INVOIC')) {
      return {
        program: 'RBDAPP01',
        tcode: 'BD87',
        description: 'Inbound Logistics Invoice Verification Report'
      };
    }

    return {
      program: 'RBDMANI2',
      tcode: 'BD87',
      description: 'Standard SAP Error IDoc Reprocessing Engine'
    };
  }

  private generateExplanation(idoc: IDoc): SapEccIdocExplanationResult {
    const s = this.messageStatusRecord(idoc);
    const statusText = this.statusDescription(idoc.currentStatus);
    const english = s?.messageCode ? this.t100Text(s.messageCode, s.messageNum || '', (s as any).params || []) : '';
    const facts = [
      `IDoc ${idoc.id} (${idoc.direction}, message type ${idoc.messageType || idoc.type || 'not set'}${idoc.partner ? `, partner ${idoc.partner}` : ''}${idoc.port ? `, port ${idoc.port}` : ''}) is in status ${idoc.currentStatus}${statusText ? ` \u2013 ${statusText}` : ''}.`,
      s?.description ? `SAP's status message${s.messageCode ? ` ${s.messageCode} ${s.messageNum}` : ''}: "${s.description}"${english && english !== s.description ? ` (English: "${english}")` : ''}${s.timestamp ? ` (logged ${s.timestamp}${s.userId ? ` by ${s.userId}` : ''})` : ''}.` : 'SAP logged no message text for this status.'
    ];
    return {
      idocNumber: idoc.id,
      messageType: idoc.messageType || idoc.type,
      status: idoc.currentStatus,
      statusText: s?.description || statusText,
      plainLanguageExplanation: facts.join(' '),
      t100MessageDetails: s?.messageCode ? {
        messageClass: s.messageCode,
        messageNumber: s.messageNum || '',
        fullMessageText: english || s.description,
        originatingProgram: (s as any).program || ''
      } : undefined,
      segmentValidationErrors: [],
      sproConfigRequired: undefined,
      resolutionSteps: this.resolutionSteps(idoc, s)
    } as any;
  }

  // Latest status record that carries an SAP message (the one that explains the current state).
  private messageStatusRecord(idoc: IDoc): (IDocStatus & { program?: string; params?: string[] }) | undefined {
    const st = (idoc.statuses || []) as any[];
    let k = st.length - 1;
    while (k > 0 && st[k - 1].status === idoc.currentStatus) k--;
    // First message of the latest block of the current status = the cause SAP reported.
    return st.slice(k).find(s => s.status === idoc.currentStatus && s.description) || [...st].reverse().find(s => s.description);
  }

  private statusTextCache: Record<string, string> | null = null;

  /** English message text from T100 with the IDoc's message parameters filled in. */
  private t100Text(msgClass: string, msgNo: string, params: string[]): string {
    try {
      const cls = msgClass.trim().replace(/'/g, "''");
      const no = msgNo.trim().padStart(3, '0').replace(/'/g, "''");
      const res = sapEccTableGateway.readTable({ tableName: 'T100', fields: ['TEXT'], filters: [`SPRSL = 'E' AND ARBGB = '${cls}' AND MSGNR = '${no}'`], row_limit: 1 });
      const text = String((res.dataRows || res.rows || [])[0]?.TEXT || '').trim();
      let n = 0;
      return text.replace(/&(\d)?/g, (_m, d) => params[d ? Number(d) - 1 : n++] ?? '').replace(/\s+/g, ' ').trim();
    } catch {
      return '';
    }
  }
  /** Live IDoc status descriptions from TEDS2 (WE47). */
  private statusDescription(status: string): string {
    if (!this.statusTextCache) {
      try {
        const res = sapEccTableGateway.readTable({ tableName: 'TEDS2', fields: ['STATUS', 'DESCRP'], filters: ["LANGUA = 'E'"], row_limit: 200 });
        this.statusTextCache = Object.fromEntries((res.dataRows || res.rows || []).map((r: any) => [String(r.STATUS).trim(), String(r.DESCRP || '').trim()]));
      } catch {
        return '';
      }
    }
    return this.statusTextCache[String(status).padStart(2, '0')] || '';
  }

  // Standard SAP ALE/EDI handling for the IDoc's direction and status (no system-specific values).
  private resolutionSteps(idoc: IDoc, s?: { messageCode?: string; messageNum?: string }): string[] {
    const outboundPortError = ['02', '04', '05', '25', '26', '29', '20', '22'].includes(idoc.currentStatus);
    if (outboundPortError) return [
      `Display IDoc ${idoc.id} in WE02/WE05 and read the status record.`,
      `Check port ${idoc.port || '(see control record)'} in WE21 and its RFC destination in SM59 (connection test).`,
      `Check the partner profile ${idoc.partner || ''} in WE20.`,
      'Resend the IDoc with BD87 (or program RSEOUT00) once the cause is fixed.'
    ];
    return [
      `Display IDoc ${idoc.id} in WE02/WE05 and read the status record${s?.messageCode ? ` (message ${s.messageCode} ${s.messageNum}; long text in SE91)` : ''}.`,
      'Correct the master data, customizing or IDoc data that the SAP message names (edit the IDoc with WE19 if the data itself is wrong).',
      `Check the inbound partner profile ${idoc.partner || ''} and process code in WE20.`,
      'Reprocess with BD87 (or program RBDMANI2 for status 51) and confirm the new status in WE02.'
    ];
  }

  private analyzeRootCause(idoc: IDoc): SapEccIdocRootCauseAnalysis {
    const s = this.messageStatusRecord(idoc);
    const statusText = this.statusDescription(idoc.currentStatus);
    const inbound = idoc.direction === 'Inbound';
    const portError = ['02', '04', '05', '25', '26', '29', '20', '22'].includes(idoc.currentStatus);
    const history = (idoc.statuses || []).map(st => `${st.status}${st.timestamp ? ` (${st.timestamp})` : ''}`).join(' \u2192 ');
    const steps = this.resolutionSteps(idoc, s);
    const english = s?.messageCode ? this.t100Text(s.messageCode, s.messageNum || '', (s as any).params || []) : '';
    return {
      idocNumber: idoc.id,
      status: idoc.currentStatus,
      statusDescription: statusText || `Status ${idoc.currentStatus}`,
      direction: idoc.direction,
      messageType: idoc.messageType || idoc.type,
      messageClass: s?.messageCode || '',
      messageNumber: s?.messageNum || '',
      messageText: s?.description || '',
      category: idoc.currentStatus === '51' ? 'APPLICATION_ERROR_51' : portError ? 'PORT_RFC_ERROR_02' : 'OTHER',
      rootCauseTitle: s?.description
        ? `SAP message${s.messageCode ? ` ${s.messageCode} ${s.messageNum}` : ''}: ${(english || s.description).slice(0, 140)}`
        : `Status ${idoc.currentStatus}${statusText ? ` \u2013 ${statusText}` : ''} (SAP logged no message text)`,
      rootCauseDetails: [
        s?.description ? `SAP reports: "${s.description}"${s.program ? ` (raised by ${s.program})` : ''}.` : '',
        history ? `Status history: ${history}.` : '',
        `${inbound ? 'Sender' : 'Receiver'}: ${idoc.partner || 'not set'}${idoc.port ? `, port ${idoc.port}` : ''}.`
      ].filter(Boolean).join(' '),
      technicalDiagnostic: `Read live from EDIDC (control record) and ${idoc.statuses?.length || 0} EDIDS status record(s); status text from TEDS2.`,
      tableInspected: 'EDIDC / EDIDS',
      fieldInspected: 'STATUS / STAMID / STAMNO / STAPA1-4',
      actualValue: `Status ${idoc.currentStatus}`,
      expectedValue: inbound ? '53 (application document posted)' : '03 / 12 (passed to port / dispatched)',
      businessImpactSummary: inbound
        ? `The ${idoc.messageType || 'IDoc'} data from ${idoc.partner || 'the sender'} is not posted in SAP until this IDoc is processed successfully.`
        : `The ${idoc.messageType || 'IDoc'} data has not reached ${idoc.partner || 'the receiver'} until this IDoc is sent successfully.`,
      recommendedRemediation: steps.slice(1).join(' '),
      remediationTcode: portError ? 'WE02 / WE21 / SM59 / BD87' : 'WE02 / WE19 / WE20 / BD87',
      autoFixable: false,
      requiresApproval: true,
      approvalRiskTier: 'TIER_1_STANDARD'
    } as any;
  }

  private determineBusinessRelation(idoc: IDoc): SapEccIdocBusinessRelation {
    const type = (idoc.messageType || idoc.type || '').toUpperCase();
    const inbound = idoc.direction === 'Inbound';
    // Standard SAP message type -> business object (key table / key field / display transaction).
    const objects: { test: RegExp; object: string; table: string; key: string; tcode: string; fields: string[] }[] = [
      { test: /^(ORDERS|ORDCHG)/, object: inbound ? 'SALES_ORDER' : 'PURCHASE_ORDER', table: inbound ? 'VBAK' : 'EKKO', key: inbound ? 'VBELN' : 'EBELN', tcode: inbound ? 'VA03' : 'ME23N', fields: inbound ? ['VBELN', 'AUART', 'VKORG', 'KUNNR', 'NETWR', 'WAERK', 'ERDAT'] : ['EBELN', 'BSART', 'BUKRS', 'LIFNR', 'BEDAT'] },
      { test: /^ORDRSP/, object: 'PURCHASE_ORDER', table: 'EKKO', key: 'EBELN', tcode: 'ME23N', fields: ['EBELN', 'BSART', 'BUKRS', 'LIFNR', 'BEDAT'] },
      { test: /^(DESADV|DELVRY|SHPCON)/, object: 'DELIVERY', table: 'LIKP', key: 'VBELN', tcode: 'VL03N', fields: ['VBELN', 'LFART', 'VSTEL', 'KUNNR', 'WADAT'] },
      { test: /^(INVOIC|GSVERF)/, object: inbound ? 'SUPPLIER_INVOICE' : 'BILLING_DOCUMENT', table: inbound ? 'RBKP' : 'VBRK', key: inbound ? 'BELNR' : 'VBELN', tcode: inbound ? 'MIR4' : 'VF03', fields: inbound ? ['BELNR', 'GJAHR', 'BUKRS', 'LIFNR', 'RMWWR', 'WAERS'] : ['VBELN', 'FKART', 'VKORG', 'BUKRS', 'KUNAG', 'NETWR', 'WAERK'] },
      { test: /^MATMAS/, object: 'MATERIAL', table: 'MARA', key: 'MATNR', tcode: 'MM03', fields: ['MATNR', 'MTART', 'MATKL', 'MEINS'] },
      { test: /^DEBMAS/, object: 'CUSTOMER', table: 'KNA1', key: 'KUNNR', tcode: 'XD03', fields: ['KUNNR', 'NAME1', 'LAND1', 'ORT01'] },
      { test: /^CREMAS/, object: 'VENDOR', table: 'LFA1', key: 'LIFNR', tcode: 'XK03', fields: ['LIFNR', 'NAME1', 'LAND1', 'ORT01'] },
      { test: /^(FIDCCP|FIDCC|ACC_DOCUMENT|FIROLL)/, object: 'ACCOUNTING_DOCUMENT', table: 'BKPF', key: 'BELNR', tcode: 'FB03', fields: ['BUKRS', 'BELNR', 'GJAHR', 'BLART', 'BUDAT'] }
    ];
    const obj = objects.find(o => o.test.test(type));
    // On successful posting SAP logs the created document number as a status-53 message parameter.
    const posted = [...(idoc.statuses || [])].reverse().find((st: any) => st.status === '53' && st.params?.length) as any;
    const docId = String(posted?.params?.find((p: string) => /^\d{4,}$/.test(p)) || '').trim();
    let row: any = null;
    if (obj && docId) {
      try {
        const keyValue = /^\d+$/.test(docId) ? docId.padStart(10, '0') : docId;
        const res = sapEccTableGateway.readTable({ tableName: obj.table, fields: obj.fields, filters: [`${obj.key} = '${keyValue.replace(/'/g, "''")}'`], row_limit: 1 });
        row = (res.dataRows || res.rows || [])[0] || null;
      } catch { row = null; }
    }
    const summary = row ? Object.entries(row).filter(([, v]) => String(v || '').trim()).map(([k, v]) => `${k}=${String(v).trim()}`).join(', ') : '';
    return {
      idocNumber: idoc.id,
      messageType: idoc.messageType || idoc.type,
      direction: idoc.direction,
      partnerNumber: idoc.partner,
      partnerType: idoc.partnerType,
      businessObjectType: obj?.object || 'NOT_DETERMINED',
      businessDocumentId: row ? docId : '',
      companyCode: String(row?.BUKRS || ''),
      salesOrg: String(row?.VKORG || ''),
      plant: String(row?.WERKS || row?.VSTEL || ''),
      status: row
        ? `Document ${docId} exists in SAP (${obj!.table})`
        : posted ? `SAP logged document ${docId || '(no number)'} on status 53, but it was not found in ${obj?.table || 'a known table'}`
        : `No application document posted yet (current status ${idoc.currentStatus})`,
      documentDate: idoc.date,
      relationshipDescription: row
        ? `${idoc.messageType} IDoc ${idoc.id} posted ${obj!.object.toLowerCase().replace(/_/g, ' ')} ${docId}.`
        : `SAP has not recorded a posted business document for IDoc ${idoc.id}.`,
      primaryTable: obj?.table || 'EDIDC',
      linkedTables: row ? [{ tableName: obj!.table, keyField: obj!.key, keyValue: docId, recordSummary: summary }] : [],
      tcode: row ? obj!.tcode : 'WE02',
      webguiDirectLink: row ? `/sap/bc/gui/sap/its/webgui?~transaction=${obj!.tcode}` : `/sap/bc/gui/sap/its/webgui?~transaction=WE02`
    } as any;
  }

  /**
   * Process Natural Language Prompt for IDoc Agent
   */
  public executePrompt(prompt: string, client: string = '800'): SapEccIdocAgentExecutionResult {
    const p = prompt.toLowerCase();

    // 1. Show status 51 IDocs
    if (p.includes('status 51') || p.includes('51 idocs') || p.includes('status 51 idoc')) {
      return this.getStatus51Idocs({ client });
    }

    const idocNum = (prompt.match(/\b(\d{4,16})\b/) || [])[1];

    // 2-5. Single-IDoc actions need an IDoc number from the question; otherwise list the failed IDocs.
    if (idocNum && p.includes('explain') && (p.includes('idoc') || p.includes('error'))) return this.explainIdocError(idocNum, client);
    if (idocNum && (p.includes('relat') || p.includes('business doc') || p.includes('document flow') || p.includes('linked doc'))) return this.relateIdocToBusinessDocument(idocNum, client);
    if (idocNum && (p.includes('root cause') || p.includes('why did idoc fail') || p.includes('diagnos'))) return this.determineRootCause(idocNum, client);
    if (idocNum && (p.includes('reprocess') || p.includes('bd87') || p.includes('rbdapp01') || p.includes('rbdmani2'))) {
      const execRes: any = this.explainIdocError(idocNum, client);
      execRes.action = 'REPROCESS_WORKFLOW';
      execRes.message = `IDoc ${idocNum} was not reprocessed: this app reads ECC read-only. Reprocess it in SAP with BD87, then ask again to see its new live status.`;
      return execRes;
    }

    // Default: Find Failed IDocs
    return this.findFailedIdocs({ client });
  }
}

export const eccIdocAgentEngine = EccIdocAgentEngine.getInstance();
