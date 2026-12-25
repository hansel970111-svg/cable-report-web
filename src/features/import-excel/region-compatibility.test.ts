import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { importExcel } from './import-excel';
import { parseLength } from './cable-length';

type Sheet = [string, unknown[][]];
function workbook(...sheets: Sheet[]) {
  const w = XLSX.utils.book_new();
  for (const [title, rows] of sheets) {
    XLSX.utils.book_append_sheet(w, XLSX.utils.aoa_to_sheet(rows), title);
  }
  return {
    includeIntegrity: true, fileName: 'lab.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    bytes: XLSX.write(w, { type: 'buffer', bookType: 'xlsx' }),
  };
}
const master: Sheet = ['Horizontal Cabling', [
  ['A设备','A位置','A端口','ODF1','','ODF2','','Z设备','Z位置','Z端口','长度','线号','Cable type'],
  ['','','','长度','线号','长度','线号'],
  ['AA','R1','THGigabitEthernet0/13','','','','','BB','R2','P2',25,'#0001','200G MPO'],
  ['CC','R3','P1',8,'#03','','','DD','R4','P2',14,'#04','LC'],
]];
const print: Sheet = ['Horizontal Cabling - 同包间（可打）', [
  ['A设备','A位置','A端口','Z设备','Z位置','Z端口','长度','线号','Cable type'],
  ['AA','R1','200GE0/13','BB','R2','P2',25,'#0001','200G MPO'],
]];
const summary: Sheet = ['Vertical Cabling', [
  ['A End','','','Z End','Cable Type','Length','QTY'],
  ['Device','Rack&Room','RU','Device'],
  ['SW1','R1-01','01','Console','红网',7,2],
]];
const detail: Sheet = ['垂直布线表', [
  ['A设备','A位置','U位','Z设备','Z位置','Z端口','线缆类型','长度'],
  ['SW1','新建设备','01','Z1','R3','P1','红网',7],
  ['SW1','新建设备','01','Z2','R4','P2','红网',7],
]];
const vertical = 'Cat 5e (Vertical Cabling)';
describe('local templates and duplicate print ranges', () => {
  it('uses the numbered direct pair even with unused ODF columns and counts a print view once', () => {
    const x = importExcel(workbook(master, print),'MPO');
    expect(x.rows).toMatchObject([{ cableNumber:'#0001', length:25, source:{rowNumber:3} }]);
    expect(x.metadata.integrity?.sheets[1]).toMatchObject({linked:1,imported:0});
  });
  it('keeps the last numbered hop on the parent header and marks the unused slot', () => {
    const x = importExcel(workbook(master),'LC');
    expect(x.rows.map(r => [r.cableNumber,r.length,r.source.expansionIndex])).toEqual([['#03',8,0],['#04',14,2]]);
    expect(x.metadata.integrity?.sheets[0]).toMatchObject({inactive:1,skipped:0});
  });
  it('rejects conflicting lengths in a print view instead of picking one', () => {
    const copy = structuredClone(print);
    copy[1][1][6]=30;
    expect(() => importExcel(workbook(master,copy),'MPO')).toThrow(expect.objectContaining({code:'ROW_EVIDENCE_CONFLICT'}));
  });
  it('keeps identical records on independent working sheets', () => {
    expect(importExcel(workbook(['Line A',print[1]],['Line B',print[1]]),'MPO').rows).toHaveLength(2);
  });
  it('never pairs a blank numbered segment to a total and keeps it as a repairable draft', () => {
    const w=workbook(['Cross', [['线号','长度','线号','长度','总长度','线缆类型'],['001',5,'002','',90,'LC']]]);
    const x=importExcel(w,'LC');
    expect(x.rows.map(r=>[r.cableNumber, r.length, r.lengthIssue?.code])).toEqual([
      ['001', 5, undefined],
      ['002', null, 'LENGTH_MISSING'],
    ]);
    expect(x.metadata.repairableLengthCount).toBe(1);
    expect(x.metadata.lengthWarnings?.[0]).toContain('D2');
  });
  it('preserves automatic numbering for fully specified interfaces with no wire ID column', () => {
    const w=workbook(['Fiber', [['A端位置','A端端口','接口类型','线缆类型','B端位置','B端端口','线长'],
      ['RA','P1','MPO','多模','RB','P3','0,5 m'],['RA','P2','MPO','多模','RB','P4','70 cm']]]);
    expect(importExcel(w,'MPO').rows.map(r=>[r.cableNumber,r.length])).toEqual([['MPO 1',0.5],['MPO 2',0.7]]);
  });
  it('does not make automatic records from an interface and two locations alone', () => {
    const w=workbook(['Fiber', [['A端位置','接口类型','线缆类型','B端位置','线长'],['RA','LC','单模','RB',10]]]);
    expect(()=>importExcel(w,'LC')).toThrow();
  });
  it('handles a split unit heading and does not substitute a length unit for a missing magnitude', () => {
    const w=workbook(['Fiber', [['线号','线缆类型','长度','长度单位'],['007','LC',25,'cm']]]);
    expect(importExcel(w,'LC').rows[0].length).toBe(0.25);
    expect(parseLength('10m/25m')).toEqual({error:'LENGTH_AMBIGUOUS'});
    expect(parseLength('2','Length (yd)')).toEqual({error:'LENGTH_INVALID'});
  });
});
describe('riser evidence', () => {
  it.each([true,false])('links child rows by the unique A device, RU, type, length and complete port count, reversed=%s', reverse => {
    const result=importExcel(reverse ? workbook(detail,summary) : workbook(summary,detail),vertical);
    expect(result.rows.map(r=>r.cableNumber)).toEqual(['R1-01-1','R1-01-2']);
    expect(result.metadata.integrity?.sheets[reverse?0:1]).toMatchObject({linked:2,imported:0});
  });
  it.each(['count','device','length','RU','duplicate','ambiguous'])('blocks %s conflicts instead of guessing the opposite rack', which => {
    const copy=structuredClone(detail);
    if(which==='count')copy[1].pop();
    if(which==='device')copy[1][2][0]='OTHER';
    if(which==='length')copy[1][2][7]=12;
    if(which==='RU')copy[1][2][2]='02';
    if(which==='duplicate')copy[1][2]=copy[1][1];
    const w=which==='ambiguous'?workbook(summary,copy,['Vertical Cabling 2',summary[1]]):workbook(summary,copy);
    expect(()=>importExcel(w,vertical)).toThrow(expect.objectContaining({code:'ROW_EVIDENCE_CONFLICT'}));
  });
  it('removes formatting tabs next to a delimiter and preserves the complete rack label', () => {
    const x=importExcel(workbook(['Vertical Cabling',[
      ['Rack','RU','类型','长度','QTY'],['C1-1\t-R01_03','03','红网',7,1],
    ]]),vertical);
    expect(x.rows[0].cableNumber).toBe('C1-1-R01_03-1');
    expect(x.metadata.integrity?.sheets[0].issues[0]).toMatchObject({row:2,column:'A'});
  });
});

describe('mixed direct routes and terminal links', () => {
  const horizontal = (left: string, right: string, port: string, heading = '长度') => workbook(['水平', [
    ['A端设备','A端位置','A端端口','A-ODF','','','B-ODF','','B端设备','B端位置','B端端口','线缆类型','线缆数量',heading],
    ['','','','length(m)','Port','Rack&Room','Port','length(m)'],
    ['SW1','R1','P1',left,port,'','',right,'SW2','R2','P2','LC',1,12],
  ]]);
  it('uses the single direct-link reading only with no intermediate equipment', () => {
    expect(importExcel(horizontal('直连','',''),'LC').rows[0].length).toBe(12);
    expect(importExcel(horizontal('','',''),'LC').rows[0].length).toBe(12);
    expect(importExcel(horizontal('5','15','1'),'LC').rows[0].length).toBe(70);
    expect(importExcel(horizontal('5','','1'),'LC').rows[0]).toMatchObject({
      length: null,
      lengthIssue: { code: 'LENGTH_MISSING' },
    });
    expect(importExcel(horizontal('','','1'),'LC').rows[0]).toMatchObject({
      length: null,
      lengthIssue: { code: 'LENGTH_MISSING' },
    });
    expect(importExcel(horizontal('','','','总长度'),'LC').rows[0]).toMatchObject({
      length: null,
      lengthIssue: { code: 'LENGTH_MISSING' },
    });
  });
  const third = (sticker: string) => workbook(['Cross', [
    ['A-ODF设备','长度','线号','Z-ODF设备','长度','线号',...Array(9).fill(''),'线缆类型','长度','线号','临时标签','临时标签','临时标签'],
    ['A',5,'#01','B',7,'#02',...Array(9).fill(''),'LC',13,'#03','5米 #01','7米 #02',sticker],
  ]]);
  it('requires independent sticker evidence before retaining a terminal hop', () => {
    expect(importExcel(third('13米 #03 直连'),'LC').rows.map(r => [r.cableNumber,r.length]))
      .toEqual([['#01',5],['#02',7],['#03',13]]);
    expect(importExcel(third('13米 #030 直连'),'LC').rows).toHaveLength(2);
  });
  it('uses the adjacent bridge measurement when the other bridge slot and final ID are never used', () => {
    const data = workbook(['Cross', [
      ['A-ODF设备','长度','线号','Z-ODF设备','长度','线号','A-ODF位置','长度','B-ODF位置','线号','长度','线缆类型','线号'],
      ['A',5,'#01','B',7,'#02','A1','','B2','#03',10,'LC',''],
    ]]);
    expect(importExcel(data,'LC').rows.map(r => [r.cableNumber,r.length]))
      .toEqual([['#01',5],['#02',7],['#03',10]]);
  });
  it('accepts single explicit RJ45 readings, never reach or mixed measurements', () => {
    expect(parseLength('RJ45 RED COPPER 15m','长度')).toEqual({metres:15});
    expect(parseLength('RJ45 YELLOW COPPER 1,5 m','长度')).toEqual({metres:1.5});
    expect(parseLength('RJ45 RED COPPER 15m 20m','长度')).toHaveProperty('error');
    expect(parseLength('LC 10KM SM','长度')).toHaveProperty('error');
  });
});

it('retains the original source index for an unexpanded direct MPO among optional ODF fields', () => {
  const sheets: Sheet = ['Horizontal Cabling', [
    ['A设备','A-ODF位置','线长','线号','B-ODF位置','线缆类型','路由','线长','线号'],
    ['A','','','','','MPO','直连',25,'#0001'],
    ['B','ODF1',10,'#0002','ODF2','MPO','北桥',14,'#0003'],
    ['C','ODF1','','','ODF2','MPO','北桥',15,'#0004'],
  ]];
  const result = importExcel(workbook(sheets),'MPO');
  expect(result.rows.map(r => [r.cableNumber,r.length,r.source.rowNumber,r.source.expansionIndex]))
    .toEqual([['#0001',25,2,0],['#0002',10,3,0],['#0003',14,3,1],['#0004',15,4,1]]);
});

describe('individually documented ODF patch lists', () => {
  function oneSide(side: 'A'|'Z', missing = '', other = '') {
    return workbook(['Links',[
      ['A设备','A端端口','Z端设备名称','Z端端口名称',side+'-ODF设备',side+'-ODF位置',side+'-ODF端口',
        '线号','路由','线长','临时标签','线缆类型',(side==='A'?'Z':'A')+'端ODF信息'],
      ['S1','P1','S2','P2','ODF1','R1',missing ? '' : 'P3','#01','北桥',15,'LC 15m','LC',other],
    ]]);
  }
  it.each(['A','Z'] as const)('accepts a routed, numbered single patch on the %s end only', side => {
    const x=importExcel(oneSide(side),'LC');
    expect(x.rows).toMatchObject([{cableNumber:'#01',length:15,source:{rowNumber:2,expansionIndex:0}}]);
    expect(x.metadata.integrity?.sheets[0].issues[0].reason).toContain('单端');
  });
  it('does not make a single patch out of a missing port or a populated second ODF', () => {
    for (const data of [oneSide('A','port'), oneSide('Z','','another ODF')]) {
      expect(() => importExcel(data,'LC')).toThrow(expect.objectContaining({code:'ODF_SEGMENT_COLUMNS_INVALID'}));
    }
  });
});

describe('header semantics and unnumbered links', () => {
  it('distinguishes source creation dates from test timestamps', () => {
    const data=(extra: string[]) => workbook(['Fiber',[
      ['创建日期','线缆类型','线号','长度', ...extra.slice(0,1)],
      ['2024.01.01','LC','01',15, ...extra.slice(1)],
    ]]);
    const created=importExcel(data([]),'LC');
    expect(created.rows[0].dateTime).toBeNull();
    expect(created.metadata.integrity?.sheets[0].issues[0].reason).toContain('创建');
    const invalid=importExcel(data(['测试时间','invalid']),'LC');
    expect(invalid.rows[0].dateTime).toBe('invalid');
    expect(importExcel(data(['测试时间','10-07-2026 09:00:00 AM']),'LC').rows[0].dateTime)
      .toBe('10-07-2026 09:00:00 AM');
  });
  it('asks for confirmation when all explicit wire numbers are missing on real endpoints', () => {
    const data=workbook(['Fiber',[
      ['A设备','Z设备','线缆类型','线号','长度'], ['A','Z','LC','',''],
    ]]);
    expect(() => importExcel(data,'LC')).toThrow(expect.objectContaining({
      code:'ROW_EVIDENCE_CONFLICT',location:'Fiber!D2',
    }));
  });
});

describe('MPO fan-out', () => {
  function fanout(next: number, merged = true) {
    const input=workbook(['Cross', [
      ['A-ODF设备','线号','长度','Z-ODF设备','线号','长度','线缆类型'],
      ['A','#01',10,'Z1','#02',15,'MPO 1分2'],
      ['A','',next,'Z2','#03',25,'MPO 1分2'],
    ]]);
    const w=XLSX.read(input.bytes);
    if (merged) w.Sheets.Cross['!merges']=[XLSX.utils.decode_range('B2:B3')];
    return {...input,bytes:XLSX.write(w,{type:'buffer',bookType:'xlsx'})};
  }
  it('counts a shared merged ID once, without suppressing its separate branches', () => {
    const x=importExcel(fanout(10),'MPO');
    expect(x.rows.map(r => [r.cableNumber,r.length])).toEqual([['#01',10],['#02',15],['#03',25]]);
    expect(x.metadata.integrity?.sheets[0]).toMatchObject({skipped:0,linked:1});
    expect(importExcel(fanout(10,false),'MPO').metadata.integrity?.sheets[0].skipped).toBe(1);
  });
  it('reports the exact address when the measurement for a shared ID changes', () => {
    expect(() => importExcel(fanout(8),'MPO')).toThrow(expect.objectContaining({
      code:'ROW_EVIDENCE_CONFLICT',location:'Cross!C3',
    }));
  });
});

it('never fills an empty A-end cabinet with the Z device or location', () => {
  const x = workbook(['垂直布线表',[
    ['A设备','A位置','U位','Z设备','Z位置','Z端口','线缆类型','长度'],
    ['','','01','S2','R7','P2','红网',7],
  ]]);
  expect(() => importExcel(x,vertical)).toThrow(expect.objectContaining({code:'ROW_EVIDENCE_CONFLICT'}));
});

describe('optional same-segment revisions', () => {
  const links=(revision: string) => workbook(['Cross', [
    ['A-ODF设备','长度','线号','Z-ODF设备','线缆类型','线长','新线长','线号'],
    ['A',10,'#01','B','MPO',30,revision,'#02'],
  ]]);
  it('uses the original reading only when the adjacent revision is blank', () => {
    expect(importExcel(links(''),'MPO').rows.map(x => x.length)).toEqual([10,30]);
    const x=importExcel(links('20m'),'MPO');
    expect(x.rows.map(r => r.length)).toEqual([10,20]);
    expect(x.metadata.integrity?.sheets[0].issues[0]).toMatchObject({row:2,column:'G',segment:2});
  });
  it('keeps a visible repairable issue at an invalid revision and never falls back to the old value', () => {
    const x=importExcel(links('10/20m'),'MPO');
    expect(x.rows.map(r => [r.cableNumber, r.length, r.lengthIssue?.code])).toEqual([
      ['#01', 10, undefined],
      ['#02', null, 'LENGTH_AMBIGUOUS'],
    ]);
    expect(x.metadata.integrity?.sheets[0]).toMatchObject({skipped:0, needsRepair:1, imported:2});
    expect(x.metadata.lengthWarnings?.[0]).toContain('G2');
  });
});

describe('LC vertical sheet exclusion', () => {
  it.each(['VerticalCabling', 'Vertical-Cabling', 'Vertical_Cabling'])(
    'excludes %s sheets from non-YYBX LC imports',
    verticalSheetName => {
      const data = workbook(
        [verticalSheetName, [
          ['线号', '线缆类型', '长度'],
          ['#V01', 'LC', 12],
        ]],
        ['Horizontal Fiber', [
          ['线号', '线缆类型', '长度'],
          ['#H01', 'LC', 18],
        ]],
      );
      const result = importExcel(data, 'LC');
      expect(result.rows.map(r => r.cableNumber)).toEqual(['#H01']);
      expect(result.rows[0].source.sheetName).toBe('Horizontal Fiber');
    },
  );
});
