// SAP reference model for process reverse engineering: which live ECC evidence belongs to which process step and which
// S/4HANA objects must exist in the target for the standard alternative to count as verified. No customer data here.
export type PfsAgentId = 'SD' | 'MM' | 'FI' | 'CO' | 'PP' | 'WM' | 'TM' | 'QM' | 'PM' | 'PS' | 'HCM' | 'INT';

export const PFS_AGENTS: Record<PfsAgentId | 'ABAP' | 'MIG' | 'FTS' | 'VER' | 'ORCH', string> = {
  ORCH: 'Process Intelligence Orchestration Agent',
  SD: 'SAP SD Agent (Order-to-Cash)', MM: 'SAP MM Agent (Procure-to-Pay)', FI: 'SAP FI Agent (Record-to-Report)', CO: 'SAP CO Agent (Controlling)',
  PP: 'SAP PP Agent (Plan-to-Produce)', WM: 'SAP WM/EWM Agent (Warehouse)', TM: 'SAP TM Agent (Transportation)', QM: 'SAP QM Agent (Quality)',
  PM: 'SAP PM/EAM Agent (Maintenance)', PS: 'SAP PS Agent (Projects)', HCM: 'SAP HCM Agent (Human Capital)', INT: 'SAP Integration Agent',
  ABAP: 'SAP ABAP Agent (Custom Code)', MIG: 'SAP Migration Agent (S/4HANA Compatibility)', FTS: 'SAP Fit-to-Standard Agent', VER: 'Independent Verification Agent'
};

export type PfsVolume = { table: string; where?: string; key?: string; dateField?: string; label: string };
export type PfsStep = {
  id: string; name: string; agent: PfsAgentId;
  eccStandard: string;
  /** DF14L application-component prefixes; ECC enhancements/BAdIs/modifications whose SAP package belongs here are attributed to the step. */
  components: string[];
  volume: PfsVolume[];
  /** Tables whose custom where-used (D010TAB) is attributed to the step. */
  tables: string[];
  /** VOFM include prefixes; customer routines are the 9xx/6xx includes not delivered by SAP. */
  vofm?: string[];
  outputKappl?: string[];
  messageTypes?: string[];
  s4: { alternative: string; tcodes: string[]; tables: string[]; compat?: boolean };
};
export type PfsProcess = { id: string; name: string; module: string; aliases: RegExp[]; agents: PfsAgentId[]; steps: PfsStep[]; kind?: 'End-to-end' | 'Sub-process'; parents?: string[] };

const MT_O2C = ['ORDERS', 'ORDCHG', 'ORDRSP', 'DESADV', 'SHPCON', 'INVOIC', 'REMADV'];
const MT_P2P = ['ORDERS', 'ORDCHG', 'ORDRSP', 'DESADV', 'INVOIC', 'PAYEXT', 'REMADV'];

const PFS_END_TO_END: PfsProcess[] = [
  {
    id: 'O2C', name: 'Order-to-Cash', module: 'SD', agents: ['SD', 'MM', 'FI', 'WM', 'INT'],
    aliases: [/order[\s-]*to[\s-]*cash/, /\bo2c\b/, /\botc\b/, /\bsd process/, /sales\s*(and|&)\s*distribution process/],
    steps: [
      { id: 'QUOT', name: 'Inquiry & quotation', agent: 'SD', eccStandard: 'Standard VA11/VA21 presales documents', components: ['SD-SLS-QUT', 'SD-SLS-INQ'], volume: [{ table: 'VBAK', where: "VBTYP IN ( 'A' , 'B' )", key: 'VBELN', dateField: 'ERDAT', label: 'Inquiries/quotations (VBAK VBTYP A/B)' }], tables: [], s4: { alternative: 'Sales inquiry & quotation management (VA11/VA21, Fiori Manage Sales Quotations)', tcodes: ['VA21', 'VA11'], tables: ['VBAK'] } },
      { id: 'SO', name: 'Sales order creation', agent: 'SD', eccStandard: 'Standard VA01 sales order', components: ['SD-SLS'], volume: [{ table: 'VBAK', where: "VBTYP = 'C'", key: 'VBELN', dateField: 'ERDAT', label: 'Sales orders (VBAK VBTYP C)' }], tables: ['VBAK', 'VBAP', 'VBEP', 'VBKD', 'VBPA'], vofm: ['RV45C9', 'FV45C9'], outputKappl: ['V1'], messageTypes: ['ORDERS', 'ORDCHG', 'ORDRSP'], s4: { alternative: 'Sales order management (VA01, Fiori Manage Sales Orders, API_SALES_ORDER_SRV)', tcodes: ['VA01'], tables: ['VBAK'] } },
      { id: 'PRICE', name: 'Pricing', agent: 'SD', eccStandard: 'Condition technique (KONV)', components: ['SD-BF-PR', 'SD-MD-CM'], volume: [{ table: 'KONV', label: 'Pricing conditions (KONV)' }], tables: ['KONV', 'KONP', 'KONH'], vofm: ['RV61A9', 'RV63A9', 'RV64A9'], s4: { alternative: 'S/4HANA pricing with condition technique (PRCD_ELEMENTS) and released pricing extensions', tcodes: ['VK11'], tables: ['PRCD_ELEMENTS'] } },
      { id: 'CREDIT', name: 'Credit management', agent: 'FI', eccStandard: 'SD credit management (KNKK, S066/S067)', components: ['SD-BF-CM', 'FIN-FSCM-CR'], volume: [{ table: 'KNKK', label: 'Credit control area data (KNKK)' }], tables: ['KNKK', 'S066', 'S067'], s4: { alternative: 'SAP Credit Management (FIN-FSCM-CR, UKM_BP)', tcodes: ['UKM_BP'], tables: ['UKMBP_CMS_SGM'] } },
      { id: 'ATP', name: 'Availability check (ATP)', agent: 'SD', eccStandard: 'ATP via availability check rules (VBBE)', components: ['SD-BF-AC', 'CA-ATP'], volume: [{ table: 'VBBE', label: 'Sales requirements (VBBE)' }], tables: ['VBBE'], s4: { alternative: 'S/4HANA ATP / advanced ATP (product availability check)', tcodes: ['CO09'], tables: ['VBBE'] } },
      { id: 'DLV', name: 'Delivery creation', agent: 'SD', eccStandard: 'Standard VL01N outbound delivery', components: ['LE-SHP'], volume: [{ table: 'LIKP', key: 'VBELN', dateField: 'ERDAT', label: 'Deliveries (LIKP)' }], tables: ['LIKP', 'LIPS'], vofm: ['RV50C9', 'FV50C9'], outputKappl: ['V2'], messageTypes: ['DESADV', 'SHPCON'], s4: { alternative: 'Delivery management (VL01N, Fiori Create Outbound Deliveries)', tcodes: ['VL01N'], tables: ['LIKP'] } },
      { id: 'PICK', name: 'Warehouse picking & packing', agent: 'WM', eccStandard: 'LE-WM transfer orders (LTAK/LTAP)', components: ['LE-WM', 'SCM-EWM', 'LO-HU'], volume: [{ table: 'LTAK', label: 'Transfer orders (LTAK)' }, { table: 'VEKP', label: 'Handling units (VEKP)' }], tables: ['LTAK', 'LTAP', 'LQUA', 'VEKP'], s4: { alternative: 'SAP EWM (embedded) standard warehouse processes; LE-WM only in compatibility scope', tcodes: ['/SCWM/MON', 'LT03'], tables: ['LTAK'], compat: true } },
      { id: 'GI', name: 'Goods issue', agent: 'MM', eccStandard: 'Post goods issue (movement type 601)', components: ['LE-SHP-GI', 'MM-IM'], volume: [{ table: 'MSEG', where: "BWART = '601'", key: 'MBLNR', label: 'Goods issues for deliveries (MSEG 601)' }], tables: ['MSEG', 'MKPF'], s4: { alternative: 'Goods issue on the universal material document (MATDOC)', tcodes: ['VL02N', 'MIGO'], tables: ['MATDOC'] } },
      { id: 'BILL', name: 'Billing', agent: 'SD', eccStandard: 'Standard VF01 billing', components: ['SD-BIL'], volume: [{ table: 'VBRK', key: 'VBELN', dateField: 'ERDAT', label: 'Billing documents (VBRK)' }], tables: ['VBRK', 'VBRP'], vofm: ['RV60C9', 'FV60C9'], outputKappl: ['V3'], messageTypes: ['INVOIC'], s4: { alternative: 'Billing (VF01, Fiori Create Billing Documents) with released extensibility', tcodes: ['VF01'], tables: ['VBRK'] } },
      { id: 'FIPOST', name: 'Financial posting (receivables)', agent: 'FI', eccStandard: 'FI-AR integration (BKPF/BSID)', components: ['FI-AR', 'FI-GL'], volume: [{ table: 'BSID', label: 'Open customer items (BSID)' }], tables: ['BSID', 'BKPF', 'BSEG'], s4: { alternative: 'Universal Journal integration (ACDOCA)', tcodes: ['FBL5N'], tables: ['ACDOCA'] } },
      { id: 'PAY', name: 'Incoming payment & reconciliation', agent: 'FI', eccStandard: 'Clearing and bank statement processing (BSAD, FEBEP)', components: ['FI-BL'], volume: [{ table: 'BSAD', label: 'Cleared customer items (BSAD)' }, { table: 'FEBEP', label: 'Bank statement items (FEBEP)' }], tables: ['BSAD', 'FEBEP', 'FEBKO'], messageTypes: ['REMADV'], s4: { alternative: 'Cash application and bank statement reconciliation (FEBAN, Fiori Reprocess Bank Statement Items)', tcodes: ['FEBAN', 'F-28'], tables: ['ACDOCA'] } },
      { id: 'RET', name: 'Returns', agent: 'SD', eccStandard: 'Returns sales documents (VBTYP H)', components: ['SD-SLS-RE'], volume: [{ table: 'VBAK', where: "VBTYP = 'H'", key: 'VBELN', dateField: 'ERDAT', label: 'Returns (VBAK VBTYP H)' }], tables: [], s4: { alternative: 'Returns / Advanced Returns Management', tcodes: ['VA01', 'MSR_TRM'], tables: ['VBAK'] } },
      { id: 'INT', name: 'External interfaces (EDI/IDoc)', agent: 'INT', eccStandard: 'ALE/EDI partner profiles and IDocs', components: ['SD-EDI'], volume: [], tables: [], messageTypes: MT_O2C, s4: { alternative: 'Released APIs or supported IDoc message types', tcodes: ['WE20'], tables: ['EDIDC'] } }
    ]
  },
  {
    id: 'P2P', name: 'Procure-to-Pay', module: 'MM', agents: ['MM', 'FI', 'INT'],
    aliases: [/procure[\s-]*to[\s-]*pay/, /\bp2p\b/, /purchase[\s-]*to[\s-]*pay/, /\bmm process/, /procurement process/],
    steps: [
      { id: 'PR', name: 'Purchase requisition', agent: 'MM', eccStandard: 'Standard ME51N requisitions', components: ['MM-PUR-REQ'], volume: [{ table: 'EBAN', key: 'BANFN', dateField: 'BADAT', label: 'Requisition items (EBAN)' }], tables: ['EBAN', 'EBKN'], s4: { alternative: 'Purchase requisition processing (ME51N, Fiori Manage Purchase Requisitions)', tcodes: ['ME51N'], tables: ['EBAN'] } },
      { id: 'SRC', name: 'Source determination & info records', agent: 'MM', eccStandard: 'Info records and source lists (EINA/EINE/EORD)', components: ['MM-PUR-VM', 'MM-PUR-SQ', 'MM-PUR-OA'], volume: [{ table: 'EINA', label: 'Purchasing info records (EINA)' }, { table: 'EORD', label: 'Source list entries (EORD)' }], tables: ['EINA', 'EINE', 'EORD'], s4: { alternative: 'Sourcing with info records/source lists (ME11, Fiori Manage Purchasing Info Records)', tcodes: ['ME11'], tables: ['EINA'] } },
      { id: 'PO', name: 'Purchase order', agent: 'MM', eccStandard: 'Standard ME21N purchase orders', components: ['MM-PUR-PO', 'MM-PUR'], volume: [{ table: 'EKKO', key: 'EBELN', dateField: 'AEDAT', label: 'Purchase documents (EKKO)' }], tables: ['EKKO', 'EKPO', 'EKET'], outputKappl: ['EF'], messageTypes: ['ORDERS', 'ORDCHG', 'ORDRSP'], s4: { alternative: 'Purchase order management (ME21N, Fiori Manage Purchase Orders, API_PURCHASEORDER_PROCESS_SRV)', tcodes: ['ME21N'], tables: ['EKKO'] } },
      { id: 'REL', name: 'Purchase order approval', agent: 'MM', eccStandard: 'Release strategies (FRGKE)', components: ['MM-PUR-GF'], volume: [{ table: 'EKKO', where: "FRGKE <> ' '", key: 'EBELN', label: 'Purchase documents with release indicator (EKKO FRGKE)' }], tables: [], s4: { alternative: 'Flexible workflow for purchasing documents or classic release strategy', tcodes: ['ME29N'], tables: ['EKKO'] } },
      { id: 'GR', name: 'Goods receipt', agent: 'MM', eccStandard: 'MIGO goods receipt (movement type 101)', components: ['MM-IM'], volume: [{ table: 'MSEG', where: "BWART = '101'", key: 'MBLNR', label: 'Goods receipts (MSEG 101)' }], tables: ['MSEG', 'MKPF'], messageTypes: ['DESADV'], s4: { alternative: 'Goods receipt on the universal material document (MIGO, MATDOC)', tcodes: ['MIGO'], tables: ['MATDOC'] } },
      { id: 'IV', name: 'Invoice verification', agent: 'MM', eccStandard: 'Logistics invoice verification (MIRO, RBKP)', components: ['MM-IV'], volume: [{ table: 'RBKP', key: 'BELNR', dateField: 'CPUDT', label: 'Supplier invoices (RBKP)' }], tables: ['RBKP', 'RSEG'], messageTypes: ['INVOIC'], s4: { alternative: 'Supplier invoice processing (MIRO, Fiori Create Supplier Invoice, API_SUPPLIERINVOICE_PROCESS_SRV)', tcodes: ['MIRO'], tables: ['RBKP'] } },
      { id: 'APPAY', name: 'Supplier payment', agent: 'FI', eccStandard: 'Automatic payment program (F110, REGUH)', components: ['FI-AP', 'FI-BL-PT'], volume: [{ table: 'REGUH', label: 'Payment run items (REGUH)' }, { table: 'BSAK', label: 'Cleared vendor items (BSAK)' }], tables: ['REGUH', 'BSAK', 'BSIK'], messageTypes: ['PAYEXT'], s4: { alternative: 'Automatic payments (F110, Fiori Manage Automatic Payments)', tcodes: ['F110'], tables: ['ACDOCA'] } },
      { id: 'INT', name: 'External interfaces (EDI/IDoc)', agent: 'INT', eccStandard: 'ALE/EDI partner profiles and IDocs', components: ['MM-PUR-EDI'], volume: [], tables: [], messageTypes: MT_P2P, s4: { alternative: 'Released APIs or supported IDoc message types', tcodes: ['WE20'], tables: ['EDIDC'] } }
    ]
  },
  {
    id: 'R2R', name: 'Record-to-Report', module: 'FI', agents: ['FI', 'CO'],
    aliases: [/record[\s-]*to[\s-]*report/, /\br2r\b/, /\bfi process/, /financial (accounting|close) process/],
    steps: [
      { id: 'GL', name: 'General ledger posting', agent: 'FI', eccStandard: 'FI-GL documents (BKPF/BSEG, new G/L FAGLFLEXA)', components: ['FI-GL'], volume: [{ table: 'BKPF', key: 'BELNR', dateField: 'CPUDT', label: 'Accounting documents (BKPF)' }], tables: ['BKPF', 'BSEG', 'FAGLFLEXA', 'BSIS', 'BSAS'], s4: { alternative: 'Universal Journal (ACDOCA, Fiori Post General Journal Entries)', tcodes: ['FB50'], tables: ['ACDOCA'] } },
      { id: 'AP', name: 'Accounts payable', agent: 'FI', eccStandard: 'Vendor open items (BSIK/BSAK)', components: ['FI-AP'], volume: [{ table: 'BSIK', label: 'Open vendor items (BSIK)' }], tables: ['BSIK', 'BSAK'], s4: { alternative: 'Accounts payable on the Universal Journal (FBL1N, Fiori Manage Supplier Line Items)', tcodes: ['FBL1N'], tables: ['ACDOCA'] } },
      { id: 'AR', name: 'Accounts receivable', agent: 'FI', eccStandard: 'Customer open items (BSID/BSAD)', components: ['FI-AR'], volume: [{ table: 'BSID', label: 'Open customer items (BSID)' }], tables: ['BSID', 'BSAD'], s4: { alternative: 'Accounts receivable on the Universal Journal (FBL5N, Fiori Manage Customer Line Items)', tcodes: ['FBL5N'], tables: ['ACDOCA'] } },
      { id: 'AA', name: 'Asset accounting', agent: 'FI', eccStandard: 'Classic asset accounting (ANLA/ANLC/ANEP)', components: ['FI-AA'], volume: [{ table: 'ANLA', label: 'Fixed assets (ANLA)' }], tables: ['ANLA', 'ANLC', 'ANEP'], s4: { alternative: 'New Asset Accounting (FAAT_DOC_IT, Universal Journal)', tcodes: ['AS01'], tables: ['FAAT_DOC_IT'] } },
      { id: 'BANK', name: 'Bank accounting', agent: 'FI', eccStandard: 'Electronic bank statements (FEBKO/FEBEP)', components: ['FI-BL'], volume: [{ table: 'FEBKO', label: 'Bank statements (FEBKO)' }], tables: ['FEBKO', 'FEBEP'], s4: { alternative: 'Bank statement processing and Bank Account Management', tcodes: ['FEBAN'], tables: ['FEBKO'] } },
      { id: 'CLOSE', name: 'Period-end closing', agent: 'FI', eccStandard: 'Posting period control (T001B) and closing programs', components: ['FI-GL-CL', 'FI-GL-GL-G'], volume: [{ table: 'T001B', label: 'Posting period variants (T001B)' }], tables: [], s4: { alternative: 'Financial close (posting periods OB52, SAP Financial Closing cockpit)', tcodes: ['OB52'], tables: ['T001B'] } }
    ]
  },
  {
    id: 'CO', name: 'Controlling', module: 'CO', agents: ['CO', 'FI'],
    aliases: [/\bcontrolling process/, /\bco process/],
    steps: [
      { id: 'CCA', name: 'Cost center accounting', agent: 'CO', eccStandard: 'CO-OM line items and totals (COEP/COSS/COSP)', components: ['CO-OM-CCA', 'CO-OM'], volume: [{ table: 'COEP', label: 'CO line items (COEP)' }, { table: 'CSKS', label: 'Cost centers (CSKS)' }], tables: ['COEP', 'COSS', 'COSP', 'CSKS'], s4: { alternative: 'Cost center accounting on the Universal Journal (ACDOCA)', tcodes: ['KS01'], tables: ['ACDOCA'] } },
      { id: 'IO', name: 'Internal orders', agent: 'CO', eccStandard: 'Overhead orders (AUFK)', components: ['CO-OM-OPA'], volume: [{ table: 'AUFK', where: "AUTYP = '01'", key: 'AUFNR', dateField: 'ERDAT', label: 'Internal orders (AUFK AUTYP 01)' }], tables: ['AUFK'], s4: { alternative: 'Internal orders (KO01) on the Universal Journal', tcodes: ['KO01'], tables: ['ACDOCA'] } },
      { id: 'COPA', name: 'Profitability analysis', agent: 'CO', eccStandard: 'CO-PA operating concerns (TKEB)', components: ['CO-PA'], volume: [{ table: 'TKEB', label: 'Operating concerns (TKEB)' }], tables: [], s4: { alternative: 'Margin analysis (account-based CO-PA in ACDOCA)', tcodes: ['KE30'], tables: ['ACDOCA'] } },
      { id: 'PC', name: 'Product costing', agent: 'CO', eccStandard: 'Cost estimates (KEKO/KEPH)', components: ['CO-PC'], volume: [{ table: 'KEKO', label: 'Cost estimates (KEKO)' }], tables: ['KEKO', 'KEPH'], s4: { alternative: 'Product cost planning (CK11N) with Material Ledger', tcodes: ['CK11N'], tables: ['KEKO'] } }
    ]
  },
  {
    id: 'P2PROD', name: 'Plan-to-Produce', module: 'PP', agents: ['PP', 'MM', 'CO'],
    aliases: [/plan[\s-]*to[\s-]*produce/, /plan[\s-]*to[\s-]*manufacture/, /\bpp process/, /production planning process/, /manufacturing process/],
    steps: [
      { id: 'DEM', name: 'Demand management', agent: 'PP', eccStandard: 'Planned independent requirements (PBIM)', components: ['PP-MP-DEM'], volume: [{ table: 'PBIM', label: 'Planned independent requirements (PBIM)' }], tables: ['PBIM', 'PBED'], s4: { alternative: 'Demand management (MD61, Fiori Maintain PIRs)', tcodes: ['MD61'], tables: ['PBIM'] } },
      { id: 'MRP', name: 'Material requirements planning', agent: 'PP', eccStandard: 'Classic MRP (MDKP)', components: ['PP-MRP'], volume: [{ table: 'MDKP', label: 'MRP list headers (MDKP)' }, { table: 'PLAF', label: 'Planned orders (PLAF)' }], tables: ['MDKP', 'PLAF'], s4: { alternative: 'MRP Live (MD01N) and MRP cockpit', tcodes: ['MD01N'], tables: ['PLAF'] } },
      { id: 'BD', name: 'BOM & routing master data', agent: 'PP', eccStandard: 'BOMs and routings (STKO/PLKO)', components: ['PP-BD'], volume: [{ table: 'STKO', label: 'BOM headers (STKO)' }, { table: 'PLKO', label: 'Task list headers (PLKO)' }], tables: ['STKO', 'STPO', 'PLKO', 'PLPO', 'CRHD'], s4: { alternative: 'BOM and routing management (CS01/CA01)', tcodes: ['CS01', 'CA01'], tables: ['STKO'] } },
      { id: 'PO', name: 'Production order execution', agent: 'PP', eccStandard: 'Production orders (AUFK/AFKO)', components: ['PP-SFC'], volume: [{ table: 'AUFK', where: "AUTYP = '10'", key: 'AUFNR', dateField: 'ERDAT', label: 'Production orders (AUFK AUTYP 10)' }], tables: ['AFKO', 'AFPO', 'RESB'], s4: { alternative: 'Production order management (CO01, Fiori Manage Production Orders)', tcodes: ['CO01'], tables: ['AFKO'] } },
      { id: 'CONF', name: 'Confirmation', agent: 'PP', eccStandard: 'Order confirmations (AFRU)', components: ['PP-SFC-EXE'], volume: [{ table: 'AFRU', label: 'Confirmations (AFRU)' }], tables: ['AFRU'], s4: { alternative: 'Production order confirmation (CO11N)', tcodes: ['CO11N'], tables: ['AFRU'] } },
      { id: 'GM', name: 'Component issue & goods receipt', agent: 'MM', eccStandard: 'Goods movements 261/101 for orders', components: ['MM-IM'], volume: [{ table: 'MSEG', where: "BWART = '261'", key: 'MBLNR', label: 'Component issues (MSEG 261)' }], tables: ['MSEG', 'MKPF'], s4: { alternative: 'Goods movements on the universal material document (MATDOC)', tcodes: ['MIGO'], tables: ['MATDOC'] } }
    ]
  },
  {
    id: 'WH', name: 'Warehouse Management (Inbound/Outbound)', module: 'WM', agents: ['WM', 'MM', 'SD'],
    aliases: [/warehouse (management )?process/, /\bewm process/, /\bwm process/, /inbound[\s-]*to[\s-]*outbound/, /putaway (and|&) picking/],
    steps: [
      { id: 'INB', name: 'Inbound & putaway', agent: 'WM', eccStandard: 'WM putaway transfer orders (LTAK TRART E)', components: ['LE-WM-TFM', 'LE-WM'], volume: [{ table: 'LTAK', where: "TRART = 'E'", key: 'TANUM', label: 'Putaway transfer orders (LTAK TRART E)' }], tables: ['LTAK', 'LTAP'], s4: { alternative: 'EWM inbound processing (embedded EWM)', tcodes: ['/SCWM/MON'], tables: ['LTAK'], compat: true } },
      { id: 'OUT', name: 'Outbound picking', agent: 'WM', eccStandard: 'WM picking transfer orders (LTAK TRART A)', components: ['LE-WM'], volume: [{ table: 'LTAK', where: "TRART = 'A'", key: 'TANUM', label: 'Picking transfer orders (LTAK TRART A)' }], tables: ['LTAK', 'LTAP'], s4: { alternative: 'EWM outbound processing (embedded EWM)', tcodes: ['/SCWM/MON'], tables: ['LTAK'], compat: true } },
      { id: 'PACK', name: 'Packing (handling units)', agent: 'WM', eccStandard: 'Handling unit management (VEKP)', components: ['LO-HU'], volume: [{ table: 'VEKP', label: 'Handling units (VEKP)' }], tables: ['VEKP', 'VEPO'], s4: { alternative: 'Handling unit management / EWM packing', tcodes: ['HU02'], tables: ['VEKP'] } },
      { id: 'STOCK', name: 'Bin stock & inventory', agent: 'WM', eccStandard: 'Quants and WM physical inventory (LQUA/LINK)', components: ['LE-WM-PI'], volume: [{ table: 'LQUA', label: 'Quants (LQUA)' }, { table: 'LINK', label: 'WM inventory documents (LINK)' }], tables: ['LQUA', 'LAGP', 'LINK'], s4: { alternative: 'EWM physical inventory and stock management', tcodes: ['/SCWM/PI_PROCESS'], tables: ['LQUA'], compat: true } }
    ]
  },
  {
    id: 'TRA', name: 'Transportation', module: 'TM', agents: ['TM', 'SD', 'FI'],
    aliases: [/transportation (management )?process/, /\btm process/, /freight management process/, /shipment process/],
    steps: [
      { id: 'SHIP', name: 'Shipment planning', agent: 'TM', eccStandard: 'LE-TRA shipments (VTTK)', components: ['LE-TRA'], volume: [{ table: 'VTTK', key: 'TKNUM', dateField: 'ERDAT', label: 'Shipments (VTTK)' }], tables: ['VTTK', 'VTTP'], s4: { alternative: 'SAP TM (embedded) freight orders; LE-TRA only in compatibility scope', tcodes: ['VT01N', '/SCMTMS/FRE_ORDER'], tables: ['VTTK'], compat: true } },
      { id: 'FREIGHT', name: 'Freight cost & settlement', agent: 'TM', eccStandard: 'Shipment cost documents (VFKK)', components: ['LE-TRA-FC'], volume: [{ table: 'VFKK', label: 'Shipment costs (VFKK)' }], tables: ['VFKK', 'VFKP'], s4: { alternative: 'SAP TM freight settlement', tcodes: ['VI01'], tables: ['VFKK'], compat: true } }
    ]
  },
  {
    id: 'QM', name: 'Quality Management', module: 'QM', agents: ['QM', 'MM', 'PP'],
    aliases: [/quality (management )?process/, /\bqm process/],
    steps: [
      { id: 'QP', name: 'Quality planning', agent: 'QM', eccStandard: 'Inspection plans (PLKO PLNTY Q)', components: ['QM-PT'], volume: [{ table: 'PLKO', where: "PLNTY = 'Q'", key: 'PLNNR', label: 'Inspection plans (PLKO PLNTY Q)' }], tables: ['QPMK', 'PLMK'], s4: { alternative: 'Inspection planning (QP01, Fiori Manage Inspection Plans)', tcodes: ['QP01'], tables: ['PLKO'] } },
      { id: 'QI', name: 'Inspection & usage decision', agent: 'QM', eccStandard: 'Inspection lots and usage decisions (QALS/QAVE)', components: ['QM-IM'], volume: [{ table: 'QALS', key: 'PRUEFLOS', dateField: 'ENSTEHDAT', label: 'Inspection lots (QALS)' }, { table: 'QAVE', label: 'Usage decisions (QAVE)' }], tables: ['QALS', 'QAVE', 'QAMR'], s4: { alternative: 'Inspection lot processing (QA32, Fiori Manage Usage Decisions)', tcodes: ['QA32'], tables: ['QALS'] } },
      { id: 'QN', name: 'Quality notifications', agent: 'QM', eccStandard: 'Quality notifications (QMEL)', components: ['QM-QN'], volume: [{ table: 'QMEL', key: 'QMNUM', dateField: 'ERDAT', label: 'Notifications (QMEL)' }], tables: ['QMEL', 'QMFE'], s4: { alternative: 'Quality notifications / defect management (QM01)', tcodes: ['QM01'], tables: ['QMEL'] } }
    ]
  },
  {
    id: 'PM', name: 'Plant Maintenance / EAM', module: 'PM', agents: ['PM', 'MM', 'CO'],
    aliases: [/(?<!(preventive|corrective|breakdown) )(plant )?maintenance process/, /\bpm process/, /\beam process/, /asset management process/],
    steps: [
      { id: 'TECH', name: 'Technical objects', agent: 'PM', eccStandard: 'Equipment and functional locations (EQUI/IFLOT)', components: ['PM-EQM'], volume: [{ table: 'EQUI', label: 'Equipment (EQUI)' }, { table: 'IFLOT', label: 'Functional locations (IFLOT)' }], tables: ['EQUI', 'IFLOT'], s4: { alternative: 'Technical object management (IE01/IL01)', tcodes: ['IE01'], tables: ['EQUI'] } },
      { id: 'NOTIF', name: 'Maintenance notifications', agent: 'PM', eccStandard: 'PM notifications (QMIH)', components: ['PM-WOC-MN'], volume: [{ table: 'QMIH', label: 'Maintenance notifications (QMIH)' }], tables: ['QMIH'], s4: { alternative: 'Maintenance notifications (IW21, Fiori Manage Maintenance Notifications)', tcodes: ['IW21'], tables: ['QMIH'] } },
      { id: 'ORDER', name: 'Maintenance orders', agent: 'PM', eccStandard: 'PM orders (AFIH)', components: ['PM-WOC'], volume: [{ table: 'AFIH', label: 'Maintenance orders (AFIH)' }], tables: ['AFIH'], s4: { alternative: 'Maintenance order management (IW31)', tcodes: ['IW31'], tables: ['AFIH'] } },
      { id: 'PLAN', name: 'Preventive maintenance planning', agent: 'PM', eccStandard: 'Maintenance plans (MPLA)', components: ['PM-PRM'], volume: [{ table: 'MPLA', label: 'Maintenance plans (MPLA)' }], tables: ['MPLA', 'MPOS'], s4: { alternative: 'Maintenance planning (IP01)', tcodes: ['IP01'], tables: ['MPLA'] } }
    ]
  },
  {
    id: 'PS', name: 'Project System', module: 'PS', agents: ['PS', 'CO', 'FI'],
    aliases: [/project (system )?process/, /\bps process/, /project[\s-]*to[\s-]*(close|settle)/],
    steps: [
      { id: 'STRUCT', name: 'Project planning (structures)', agent: 'PS', eccStandard: 'Projects and WBS elements (PROJ/PRPS)', components: ['PS-ST'], volume: [{ table: 'PROJ', label: 'Projects (PROJ)' }, { table: 'PRPS', label: 'WBS elements (PRPS)' }], tables: ['PROJ', 'PRPS'], s4: { alternative: 'Project structures (CJ20N, Fiori Project Builder)', tcodes: ['CJ20N'], tables: ['PROJ'] } },
      { id: 'BUDGET', name: 'Budgeting', agent: 'PS', eccStandard: 'Project budgets (BPGE)', components: ['PS-COS-BUD'], volume: [{ table: 'BPGE', label: 'Budget totals (BPGE)' }], tables: ['BPGE', 'BPEG'], s4: { alternative: 'Project budgeting (CJ30)', tcodes: ['CJ30'], tables: ['BPGE'] } },
      { id: 'SETTLE', name: 'Execution & settlement', agent: 'PS', eccStandard: 'Settlement rules (COBRB)', components: ['PS-COS', 'CO-OM-OPA-SE'], volume: [{ table: 'COBRB', label: 'Settlement rules (COBRB)' }], tables: ['COBRB'], s4: { alternative: 'Project settlement (CJ88) on the Universal Journal', tcodes: ['CJ88'], tables: ['ACDOCA'] } }
    ]
  },
  {
    id: 'HCM', name: 'Hire-to-Retire (HCM)', module: 'HCM', agents: ['HCM'],
    aliases: [/hire[\s-]*to[\s-]*retire/, /\bhcm process/, /\bhr process/],
    steps: [
      { id: 'PA', name: 'Personnel administration', agent: 'HCM', eccStandard: 'Organizational assignment infotype (PA0001)', components: ['PA-PA'], volume: [{ table: 'PA0001', label: 'Org. assignment records (PA0001)' }], tables: ['PA0001'], s4: { alternative: 'SAP HCM for S/4HANA (H4S4) / compatibility pack, or SuccessFactors Employee Central', tcodes: ['PA30'], tables: ['PA0001'], compat: true } },
      { id: 'TIME', name: 'Time management', agent: 'HCM', eccStandard: 'Absences/attendances and CATS (PA2001/PA2002/CATSDB)', components: ['PT'], volume: [{ table: 'PA2001', label: 'Absences (PA2001)' }, { table: 'CATSDB', label: 'Time sheet records (CATSDB)' }], tables: ['PA2001', 'PA2002', 'CATSDB'], s4: { alternative: 'Time management in SAP HCM for S/4HANA', tcodes: ['PA61', 'CAT2'], tables: ['PA2001'], compat: true } },
      { id: 'PY', name: 'Payroll', agent: 'HCM', eccStandard: 'Payroll results directory (HRPY_RGDIR)', components: ['PY'], volume: [{ table: 'HRPY_RGDIR', label: 'Payroll results (HRPY_RGDIR)' }], tables: ['HRPY_RGDIR'], s4: { alternative: 'Payroll in SAP HCM for S/4HANA or Employee Central Payroll', tcodes: ['PC00_M99_CALC'], tables: ['HRPY_RGDIR'], compat: true } }
    ]
  }
];

const stepOf = (processId: string, stepId: string): PfsStep => {
  const st = PFS_END_TO_END.find(p => p.id === processId)?.steps.find(s => s.id === stepId);
  if (!st) throw new Error(`Unknown process step ${processId}.${stepId}`);
  return st;
};

// Inventory Management has no end-to-end parent step set of its own, so its steps are defined here.
const IM_STEPS: PfsStep[] = [
  { id: 'IMGR', name: 'Goods receipts', agent: 'MM', eccStandard: 'Goods receipts (movement types 101/501/561)', components: ['MM-IM-GR'], volume: [{ table: 'MSEG', where: "BWART IN ( '101' , '501' , '561' )", key: 'MBLNR', label: 'Goods receipt items (MSEG 101/501/561)' }], tables: ['MKPF', 'MSEG'], s4: { alternative: 'Goods receipt on the universal material document (MIGO, Fiori Post Goods Receipt)', tcodes: ['MIGO'], tables: ['MATDOC'] } },
  { id: 'IMGI', name: 'Goods issues', agent: 'MM', eccStandard: 'Goods issues (movement types 201/221/261/551)', components: ['MM-IM-GI'], volume: [{ table: 'MSEG', where: "BWART IN ( '201' , '221' , '261' , '551' )", key: 'MBLNR', label: 'Goods issue items (MSEG 201/221/261/551)' }], tables: ['MKPF', 'MSEG', 'RESB', 'RKPF'], s4: { alternative: 'Goods issue on the universal material document (MIGO, Fiori Manage Stock)', tcodes: ['MIGO'], tables: ['MATDOC'] } },
  { id: 'IMTP', name: 'Transfer postings', agent: 'MM', eccStandard: 'Transfer postings (movement types 301/309/311/411)', components: ['MM-IM-TP'], volume: [{ table: 'MSEG', where: "BWART IN ( '301' , '309' , '311' , '411' )", key: 'MBLNR', label: 'Transfer posting items (MSEG 301/309/311/411)' }], tables: ['MSEG'], s4: { alternative: 'Transfer postings on the universal material document (MIGO, Fiori Transfer Stock)', tcodes: ['MIGO'], tables: ['MATDOC'] } },
  { id: 'IMPI', name: 'Physical inventory', agent: 'MM', eccStandard: 'Physical inventory documents (IKPF/ISEG)', components: ['MM-IM-PI'], volume: [{ table: 'IKPF', label: 'Physical inventory documents (IKPF)' }], tables: ['IKPF', 'ISEG'], s4: { alternative: 'Physical inventory (MI01/MI04/MI07, Fiori physical inventory apps)', tcodes: ['MI01'], tables: ['IKPF'] } },
  { id: 'IMSTK', name: 'Stock & valuation', agent: 'MM', eccStandard: 'Storage location stock and valuation (MARD/MBEW)', components: ['MM-IM'], volume: [{ table: 'MARD', label: 'Storage location stock records (MARD)' }, { table: 'MBEW', label: 'Valuation records (MBEW)' }], tables: ['MARD', 'MBEW', 'MCHB'], s4: { alternative: 'Stock on the universal material document with compatibility views (MMBE, Fiori Stock - Single Material)', tcodes: ['MMBE'], tables: ['MATDOC'] } }
];

type SubDef = { id: string; name: string; module: string; aliases: RegExp[]; steps: PfsStep[] };
const SUBS: SubDef[] = [
  // SD
  { id: 'SD_SALES', name: 'Sales Order Management', module: 'SD', aliases: [/sales order (management )?process/, /order management process/, /(quote|inquiry)[\s-]*to[\s-]*order/], steps: [stepOf('O2C', 'QUOT'), stepOf('O2C', 'SO'), stepOf('O2C', 'ATP')] },
  { id: 'SD_PRICE', name: 'Pricing', module: 'SD', aliases: [/pricing process/, /condition (technique|pricing) process/], steps: [stepOf('O2C', 'PRICE')] },
  { id: 'SD_CREDIT', name: 'Credit Management', module: 'SD', aliases: [/credit (management|check|control) process/], steps: [stepOf('O2C', 'CREDIT')] },
  { id: 'SD_DLV', name: 'Delivery & Shipping', module: 'SD', aliases: [/deliver(y|ies)( end[\s-]*to[\s-]*end)? process/, /shipping process/, /outbound delivery process/, /order[\s-]*to[\s-]*delivery/], steps: [stepOf('O2C', 'DLV'), stepOf('O2C', 'PICK'), stepOf('O2C', 'GI')] },
  { id: 'SD_BILL', name: 'Billing', module: 'SD', aliases: [/billing process/, /customer invoic\w* process/, /billing[\s-]*to[\s-]*cash/], steps: [stepOf('O2C', 'BILL'), stepOf('O2C', 'FIPOST')] },
  { id: 'SD_RET', name: 'Returns', module: 'SD', aliases: [/returns? (management )?process/, /return order process/], steps: [stepOf('O2C', 'RET')] },
  // MM
  { id: 'MM_PUR', name: 'Purchasing (Requisition-to-Order)', module: 'MM', aliases: [/purchas(e|ing)( order)? process/, /requisition[\s-]*to[\s-]*(order|po)\b/, /\bpr[\s-]*to[\s-]*po\b/, /sourcing process/], steps: [stepOf('P2P', 'PR'), stepOf('P2P', 'SRC'), stepOf('P2P', 'PO'), stepOf('P2P', 'REL')] },
  { id: 'MM_GR', name: 'Goods Receipt', module: 'MM', aliases: [/goods receipt process/, /\bgr process/], steps: [stepOf('P2P', 'GR')] },
  { id: 'MM_IV', name: 'Invoice Verification', module: 'MM', aliases: [/invoice verification process/, /\bliv process/, /(supplier|vendor) invoice process/], steps: [stepOf('P2P', 'IV')] },
  // WM/EWM (before Inventory Management so "warehouse ... inventory" resolves to the warehouse view)
  { id: 'WM_INB', name: 'Warehouse Inbound & Putaway', module: 'WM', aliases: [/inbound (warehouse )?process/, /putaway process/], steps: [stepOf('WH', 'INB')] },
  { id: 'WM_OUT', name: 'Warehouse Outbound Picking & Packing', module: 'WM', aliases: [/outbound (warehouse )?process/, /picking( (and|&) packing)? process/, /packing process/], steps: [stepOf('WH', 'OUT'), stepOf('WH', 'PACK')] },
  { id: 'WM_PI', name: 'Warehouse Bin Stock & Inventory', module: 'WM', aliases: [/warehouse (physical )?inventory process/, /bin (stock|management) process/], steps: [stepOf('WH', 'STOCK')] },
  { id: 'MM_INV', name: 'Inventory Management', module: 'MM', aliases: [/inventory (management )?process/, /stock (management )?process/, /goods movements? process/, /physical inventory process/], steps: IM_STEPS },
  // FI
  { id: 'FI_AP', name: 'Accounts Payable', module: 'FI', aliases: [/accounts? payable/, /\bap (end[\s-]*to[\s-]*end )?process/, /invoice[\s-]*to[\s-]*pay/], steps: [stepOf('P2P', 'IV'), stepOf('R2R', 'AP'), stepOf('P2P', 'APPAY')] },
  { id: 'FI_AR', name: 'Accounts Receivable', module: 'FI', aliases: [/accounts? receivable/, /\bar (end[\s-]*to[\s-]*end )?process/, /invoice[\s-]*to[\s-]*cash/, /collections? process/], steps: [stepOf('O2C', 'CREDIT'), stepOf('R2R', 'AR'), stepOf('O2C', 'PAY')] },
  { id: 'FI_GL', name: 'General Ledger & Closing', module: 'FI', aliases: [/general ledger process/, /\bg\/?l process/, /(period|month|year)[\s-]*end clos\w* process/], steps: [stepOf('R2R', 'GL'), stepOf('R2R', 'CLOSE')] },
  { id: 'FI_AA', name: 'Asset Accounting', module: 'FI', aliases: [/asset accounting process/, /fixed assets? process/, /acquire[\s-]*to[\s-]*retire/], steps: [stepOf('R2R', 'AA')] },
  { id: 'FI_BANK', name: 'Bank & Cash Management', module: 'FI', aliases: [/bank (accounting|statement|reconciliation) process/, /cash (management|application) process/], steps: [stepOf('R2R', 'BANK'), stepOf('O2C', 'PAY')] },
  // CO
  { id: 'CO_CCA', name: 'Cost Center & Internal Orders', module: 'CO', aliases: [/cost cent(er|re) (accounting )?process/, /internal orders? process/, /overhead (cost )?process/], steps: [stepOf('CO', 'CCA'), stepOf('CO', 'IO')] },
  { id: 'CO_PA', name: 'Profitability Analysis', module: 'CO', aliases: [/profitability analysis process/, /co[\s-]*pa process/, /margin analysis process/], steps: [stepOf('CO', 'COPA')] },
  { id: 'CO_PC', name: 'Product Costing', module: 'CO', aliases: [/product costing process/, /cost estimate process/], steps: [stepOf('CO', 'PC')] },
  // PP
  { id: 'PP_MRP', name: 'Demand & MRP Planning', module: 'PP', aliases: [/\bmrp process/, /demand (management|planning) process/, /material requirements planning process/], steps: [stepOf('P2PROD', 'DEM'), stepOf('P2PROD', 'MRP')] },
  { id: 'PP_EXEC', name: 'Production Execution', module: 'PP', aliases: [/production (order|execution) process/, /shop floor process/, /order[\s-]*to[\s-]*(confirmation|production)/], steps: [stepOf('P2PROD', 'PO'), stepOf('P2PROD', 'CONF'), stepOf('P2PROD', 'GM')] },
  { id: 'PP_MD', name: 'Production Master Data (BOM & Routing)', module: 'PP', aliases: [/(bom|bill of materials?|routing) process/, /production master data process/], steps: [stepOf('P2PROD', 'BD')] },
  // TM
  { id: 'TM_SHIP', name: 'Shipment Planning', module: 'TM', aliases: [/shipment planning process/, /transportation planning process/], steps: [stepOf('TRA', 'SHIP')] },
  { id: 'TM_FRT', name: 'Freight Cost & Settlement', module: 'TM', aliases: [/freight (cost|settlement) process/, /shipment cost process/], steps: [stepOf('TRA', 'FREIGHT')] },
  // QM
  { id: 'QM_INSP', name: 'Quality Inspection & Usage Decision', module: 'QM', aliases: [/(quality )?inspection (lot )?process/, /usage decision process/, /quality planning process/], steps: [stepOf('QM', 'QP'), stepOf('QM', 'QI')] },
  { id: 'QM_QN', name: 'Quality Notifications', module: 'QM', aliases: [/quality notifications? process/, /defect management process/, /complaint process/], steps: [stepOf('QM', 'QN')] },
  // PM
  { id: 'PM_CORR', name: 'Corrective Maintenance (Notification-to-Order)', module: 'PM', aliases: [/(corrective|breakdown) maintenance process/, /notification[\s-]*to[\s-]*order/, /work order process/], steps: [stepOf('PM', 'NOTIF'), stepOf('PM', 'ORDER')] },
  { id: 'PM_PREV', name: 'Preventive Maintenance', module: 'PM', aliases: [/preventive maintenance process/, /maintenance planning process/], steps: [stepOf('PM', 'TECH'), stepOf('PM', 'PLAN')] },
  // PS
  { id: 'PS_BUD', name: 'Project Budgeting', module: 'PS', aliases: [/project budget(ing)? process/], steps: [stepOf('PS', 'STRUCT'), stepOf('PS', 'BUDGET')] },
  { id: 'PS_SET', name: 'Project Execution & Settlement', module: 'PS', aliases: [/project (settlement|execution) process/], steps: [stepOf('PS', 'SETTLE')] },
  // HCM
  { id: 'HCM_PA', name: 'Personnel Administration', module: 'HCM', aliases: [/personnel administration process/, /employee master (data )?process/], steps: [stepOf('HCM', 'PA')] },
  { id: 'HCM_TIME', name: 'Time Management', module: 'HCM', aliases: [/time (management|recording) process/, /time ?sheet process/], steps: [stepOf('HCM', 'TIME')] },
  { id: 'HCM_PY', name: 'Payroll', module: 'HCM', aliases: [/payroll process/], steps: [stepOf('HCM', 'PY')] }
];

const PFS_SUB_PROCESSES: PfsProcess[] = SUBS.map(s => ({
  ...s, kind: 'Sub-process' as const, agents: [...new Set(s.steps.map(st => st.agent))],
  parents: PFS_END_TO_END.filter(p => s.steps.some(st => p.steps.includes(st))).map(p => p.name)
}));

export const PFS_PROCESSES: PfsProcess[] = [...PFS_END_TO_END.map(p => ({ ...p, kind: 'End-to-end' as const })), ...PFS_SUB_PROCESSES];

export type PfsDeployment = 'On-Premise' | 'Private Cloud' | 'Public Cloud';
export const PFS_DEPLOYMENTS: PfsDeployment[] = ['On-Premise', 'Private Cloud', 'Public Cloud'];

export const PFS_CATEGORIES = [
  { id: 1, label: 'Fully covered by S/4HANA standard', short: 'Standard', color: '#16a34a' },
  { id: 2, label: 'Covered through standard configuration', short: 'Configuration', color: '#0d9488' },
  { id: 3, label: 'Partially covered by S/4HANA standard', short: 'Partial', color: '#d97706' },
  { id: 4, label: 'Requires approved extensibility or SAP BTP extension', short: 'Extension', color: '#2563eb' },
  { id: 5, label: 'Requires custom redevelopment', short: 'Redevelop', color: '#dc2626' },
  { id: 6, label: 'Obsolete or redundant in S/4HANA', short: 'Obsolete', color: '#6b7280' },
  { id: 7, label: 'Requires additional investigation or business validation', short: 'Validate', color: '#7c3aed' }
] as const;

export function findPfsProcess(text: string): PfsProcess | undefined {
  const s = text.toLowerCase();
  const hit = (p: PfsProcess) => p.aliases.some(a => a.test(s)) || s.includes(p.name.toLowerCase());
  // A named end-to-end process wins; otherwise the most specific sub-process.
  return PFS_PROCESSES.find(p => p.kind === 'End-to-end' && hit(p)) || PFS_SUB_PROCESSES.find(hit);
}
