/* Independently authored compatibility boundary. Ant Design is MIT; no Tea code/assets. */
import React, { useState, createContext, useContext, useId } from 'react';
import * as A from 'antd';
import en from 'antd/locale/en_US';
import zh from 'antd/locale/zh_CN';
import dayjs from 'dayjs';
import moment from 'moment';
import { CopyOutlined, MenuFoldOutlined, MenuUnfoldOutlined } from '@ant-design/icons';

type P = { [key: string]: any; children?: React.ReactNode };
type ValueP = P & { onChange?: (value: string) => void; onKeyDown?: React.KeyboardEventHandler<HTMLInputElement> };
type DropdownP = Omit<P,'children'> & {children?: React.ReactNode | ((close:()=>void)=>React.ReactNode)};
const size = (s: string) => s === 's' ? 'small' : s === 'l' ? 'large' : 'middle';
export function ConfigProvider({locale, children}: P) { return <A.ConfigProvider locale={locale === 'en' ? en : zh}>{children}</A.ConfigProvider>; }
export function Button({type, size:s, tooltip, htmlType, children, ...p}: P) {
  const button = <A.Button {...p} htmlType={htmlType || 'button'} size={size(s)} type={type === 'weak' ? 'default' : type === 'link' ? 'link' : type === 'text' ? 'text' : type === 'primary' ? 'primary' : 'default'}>{children}</A.Button>;
  return tooltip ? <A.Tooltip title={tooltip}>{button}</A.Tooltip> : button;
}
const Required = createContext(false);
const ValueInput = React.forwardRef<any, ValueP>(function ValueInput({onChange,onPressEnter,onEnter,size:s,multiline,rows,style,required,readOnly,readonly,...p}, ref) {
  const req = useContext(Required); const C = multiline ? A.Input.TextArea : A.Input;
  return <C {...p} readOnly={readOnly !== undefined ? readOnly : readonly} ref={ref} rows={rows} required={required ?? req} style={{width:s==='full'?'100%':undefined,...style}} size={size(s)} onChange={(e:any)=>onChange?.(e.target.value)} onPressEnter={onPressEnter || onEnter}/>;
});
const Password = React.forwardRef<any, ValueP>(function Password({onChange,size:s,style,readOnly,readonly,...p},ref) { const req=useContext(Required);return <A.Input.Password {...p} readOnly={readOnly !== undefined ? readOnly : readonly} ref={ref} required={req} style={{width:s==='full'?'100%':undefined,...style}} size={size(s)} onChange={e=>onChange?.(e.target.value)}/>; });
export const Input = Object.assign(ValueInput as (p:ValueP & {ref?:React.Ref<any>})=>React.ReactNode,{Password:Password as (p:ValueP & {ref?:React.Ref<any>})=>React.ReactNode, TextArea:(p:ValueP)=><ValueInput {...p} multiline/>});
export function SearchBox({onSearch,onChange,onClear,size:s,readOnly,readonly,...p}: ValueP) {return <A.Input.Search {...p} readOnly={readOnly !== undefined ? readOnly : readonly} allowClear size={size(s)} onChange={e=>{onChange?.(e.target.value);if(!e.target.value)onClear?.();}} onSearch={onSearch}/>;}
export function Select({options=[],onChange,size:s,style,searchable,listWidth,appearance,matchButtonWidth,...p}:ValueP) {return <A.Select {...p} showSearch={searchable} optionFilterProp="label" style={{minWidth:120,width:s==='full'?'100%':undefined,...style}} popupMatchSelectWidth={listWidth || matchButtonWidth} options={options.map((o:any)=>({...o,label:o.text ?? o.label}))} onChange={onChange}/>;}
export function Segment({options=[],onChange,...p}:ValueP) {return <A.Segmented {...p} options={options.map((o:any)=>({...o,label:o.text ?? o.label}))} onChange={v=>onChange?.(String(v))}/>;}
export function Checkbox({onChange,children,value,checked,...p}:P & {onChange?:(checked:boolean)=>void}) {return <A.Checkbox {...p} checked={checked ?? value} onChange={e=>onChange?.(e.target.checked)}>{children}</A.Checkbox>;}
export function Switch({onChange,value,checked,...p}:P & {onChange?:(checked:boolean)=>void}) {return <A.Switch {...p} checked={checked ?? value} onChange={v=>onChange?.(v)}/>;}
export function Text({theme,reset,overflow,children,style,...p}:P) {return <A.Typography.Text {...p} type={theme==='weak'?'secondary':theme==='danger'?'danger':theme==='success'?'success':undefined} style={{...style,...(overflow?{overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}:{})}}>{children}</A.Typography.Text>;}
export function Tag({theme,children,...p}:P){return <A.Tag {...p} color={theme==='danger'?'error':theme==='weak'?'default':theme}>{children}</A.Tag>;}
export function Alert({type='info',children,title,description,closeable,...p}:P){return <A.Alert {...p} type={type==='warning'?'warning':type==='error'?'error':type==='success'?'success':'info'} showIcon message={title || children} description={description} closable={closeable}/>;}
export function Tooltip({title,children,...p}:P){return <A.Tooltip {...p} title={title}>{children}</A.Tooltip>;}
const Section=({children,...p}:P)=><div {...p}>{children}</div>;
export const Card=Object.assign(({children,...p}:P)=><A.Card {...p}>{children}</A.Card>,{Body:Section,Header:({children,...p}:P)=><header {...p}>{children}</header>});
export function Justify({left,right,children,style,...p}:P){return <div {...p} style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:12,...style}}><div>{left}</div>{children}<div>{right}</div></div>;}
export const Space=({children,...p}:P)=><A.Space {...p}>{children}</A.Space>;
export function H3({children,...p}:P){return <h3 {...p}>{children}</h3>;}
export function ExternalLink({children,...p}:P){return <a target="_blank" rel="noopener noreferrer" {...p}>{children}</a>;}
export function InputAdornment({before,after,children}:P){return <A.Space.Compact>{before}{children}{after}</A.Space.Compact>;}
export function Copy({text,children,disabled,loading,onClick,onCopy,...p}:P) {
  const [status,setStatus] = useState('');
  const busy = React.useRef(false);
  const statusId = useId();
  const child = React.isValidElement<P>(children) ? children : null;
  const cloneButton = child && !child.props.href && (child.type === Button || child.type === A.Button || child.type === 'button');
  const blocked = !!(disabled || loading || (cloneButton && (child.props.disabled || child.props.loading)));
  const activate = async (event:React.MouseEvent<HTMLElement>) => {
    event.stopPropagation();
    if (blocked || busy.current) { event.preventDefault(); return; }
    busy.current = true;
    setStatus('');
    try {
      const childResult = cloneButton ? child.props.onClick?.(event) : undefined;
      const parentResult = onClick !== (cloneButton ? child.props.onClick : undefined) ? onClick?.(event) : undefined;
      await Promise.all([childResult,parentResult]);
      if (event.defaultPrevented) return;
      await navigator.clipboard.writeText(String(text ?? ''));
      await onCopy?.();
      setStatus('Copied');
    } catch {
      setStatus('Copy failed. Please try again.');
    } finally {
      busy.current = false;
    }
  };
  // Clone only known real buttons. Unknown/actionable elements stay outside the
  // fallback button, so adapters never manufacture nested interactive controls.
  const actionable = (node:React.ReactNode):boolean => React.Children.toArray(node).some(c => {
    if (!React.isValidElement<P>(c)) return false;
    return typeof c.type !== 'string' || ['button','a','input','select','textarea'].includes(c.type) || c.props.role === 'button' || c.props.tabIndex !== undefined || !!c.props.onClick || actionable(c.props.children);
  });
  const separate = !cloneButton && actionable(children);
  const trigger = cloneButton ? React.cloneElement(child, {
    ...p,
    ...child.props,
    className:[p.className,child.props.className].filter(Boolean).join(' ') || undefined,
    style:{...p.style,...child.props.style},
    disabled:blocked,
    'aria-label':p['aria-label'] ?? child.props['aria-label'],
    'aria-describedby':[child.props['aria-describedby'],p['aria-describedby'],statusId].filter(Boolean).join(' '),
    ...(child.type === 'button' ? {type:child.props.type || 'button'} : {htmlType:child.props.htmlType || 'button'}),
    onClick:activate,
  }) : <A.Button {...p} htmlType="button" type="text" disabled={blocked} aria-label={p['aria-label'] ?? (children && !separate ? undefined : 'Copy')} aria-describedby={[p['aria-describedby'],statusId].filter(Boolean).join(' ')} icon={<CopyOutlined/>} onClick={activate}>{separate ? null : children}</A.Button>;
  return <>{separate && children}{trigger}<span id={statusId} role="status" aria-live="polite" aria-atomic="true">{status}</span></>;
}
export function Avatar({children,size:s,...p}:P){return <A.Avatar {...p} size={typeof s==='number'?s:s==='s'?'small':'default'}>{children}</A.Avatar>;}
export function StatusTip({status,children,emptyText,errorText,loadingText,onRetry}:P){if(status==='loading')return <div role="status"><A.Spin/>{loadingText || children}</div>;if(status==='error')return <A.Result status="error" title={errorText || children} extra={onRetry?<Button onClick={onRetry}>Retry</Button>:undefined}/>;return <A.Empty description={emptyText || children}/>;}
export function Status({children,theme}:P){return <A.Badge status={theme==='danger'?'error':theme==='success'?'success':'processing'} text={children}/>;}
export function Progress({value,percent,...p}:P){return <A.Progress {...p} percent={percent ?? value}/>;}
const FormItem=({required,label,extra,children,...p}:P)=>{const id=useId();return <A.Form.Item {...p} label={<label htmlFor={id}>{label}</label>} required={required} extra={extra}><Required.Provider value={!!required}>{React.isValidElement(children)?React.cloneElement(children as React.ReactElement<any>,{id}):children}</Required.Provider></A.Form.Item>;};
export const Form=Object.assign(({children,layout='vertical',...p}:P)=><A.Form {...p} layout={layout} component="div">{children}</A.Form>,{Item:FormItem,Text:Text});
const ModalBody=({children,...p}:P)=><section {...p}>{children}</section>;
const ModalFooter=({children,...p}:P)=><footer {...p} className="ui-modal-footer">{children}</footer>;
function ModalBase({visible,caption,size:s,onClose,disableEscape,children,...p}:P){const all=React.Children.toArray(children);const footer=all.filter((c:any)=>c.type===ModalFooter);return <A.Modal {...p} open={visible} title={caption} width={{s:480,m:680,l:960,xl:1200}[s as string] || 680} onCancel={onClose} keyboard={!disableEscape} maskClosable={!disableEscape} footer={footer.length?footer:null}>{all.filter((c:any)=>c.type!==ModalFooter)}</A.Modal>;}
export const Modal=Object.assign(ModalBase,{Body:ModalBody,Footer:ModalFooter,confirm:(p:P)=>new Promise<boolean>(resolve=>{let settled=false;const done=(v:boolean)=>{if(!settled){settled=true;resolve(v);}};A.Modal.confirm({title:p.message,content:p.description,okText:p.okText,cancelText:p.cancelText,onOk:()=>done(true),onCancel:()=>done(false),afterClose:()=>done(false)});})});
export const message=A.message;
export const notification=Object.fromEntries(['error','warning','success','info'].map(k=>[k,(p:P)=>(A.notification as any)[k]({...p,message:p.title,duration:k==='error'||k==='warning'?0:4.5})])) as Record<'error'|'warning'|'success'|'info',(p:P)=>void>;
export function Drawer({visible,caption,title,subtitle,children,onClose,size:s,showMask,...p}:P){return <A.Drawer {...p} open={visible} title={caption || title} onClose={onClose} width={s==='l'?960:680}>{subtitle && <Text theme="weak">{subtitle}</Text>}{children}</A.Drawer>;}
export const TabPanel=({children}:P)=><>{children}</>;
export function Tabs({tabs=[],activeId,onActive,children,...p}:P & {onActive?:(tab:any)=>void}){const panels=React.Children.toArray(children) as React.ReactElement<P>[];return <A.Tabs {...p} activeKey={activeId} onChange={k=>onActive?.(tabs.find((t:any)=>t.id===k)||{id:k})} items={tabs.map((t:any)=>({key:t.id,label:t.label,disabled:t.disabled,children:panels.find(c=>c.props.id===t.id)?.props.children}))}/>;}
export function Pagination({recordCount,pageIndex,pageSize,pageSizeOptions,onPagingChange,stateText,...p}:P & {onPagingChange?:(v:{pageIndex:number,pageSize:number})=>void}){return <div><A.Pagination {...p} total={recordCount} current={pageIndex} pageSize={pageSize} pageSizeOptions={pageSizeOptions} showSizeChanger={!!pageSizeOptions} onChange={(page,n)=>onPagingChange?.({pageIndex:n!==pageSize?1:page,pageSize:n})}/>{stateText}</div>;}
function DatePickerBase({value,onChange,disabledDate,...p}:P & {onChange?:(v:moment.Moment|null)=>void;disabledDate?:(d:moment.Moment)=>boolean}){return <A.DatePicker {...p} value={value?dayjs(value.valueOf()):null} disabledDate={disabledDate?(d)=>disabledDate(moment(d.valueOf())):undefined} onChange={d=>onChange?.(d?moment(d.valueOf()):null)}/>;}
export const DatePicker=Object.assign(DatePickerBase,{RangePicker:({value,onChange,disabledDate,...p}:P & {onChange?:(v:[moment.Moment|null,moment.Moment|null]|null)=>void;disabledDate?:(d:moment.Moment)=>boolean})=><A.DatePicker.RangePicker {...p} value={value?.map((v:any)=>v?dayjs(v.valueOf()):null)} disabledDate={disabledDate?(d)=>disabledDate(moment(d.valueOf())):undefined} onChange={v=>onChange?.(v?[v[0]?moment(v[0].valueOf()):null,v[1]?moment(v[1].valueOf()):null]:null)}/>});
export function Upload({children,beforeUpload,...p}:P){return <A.Upload {...p} showUploadList={false} beforeUpload={async(file)=>{await beforeUpload?.(file);return false;}}>{children}</A.Upload>;}
const ListItem=({selected,children,onClick,...p}:P)=><li role="none"><button {...p} className={selected?'ui-option selected':'ui-option'} role="menuitem" onClick={onClick}>{children}</button></li>;
export const List=Object.assign(({children,type,...p}:P)=><ul {...p} role="menu" className="ui-list">{children}</ul>,{Item:ListItem});
export function Dropdown({button,children,clickClose=true,onOpen,onClose,boxClassName,placement,...p}:DropdownP){const [open,setOpen]=useState(false);const change=(v:boolean)=>{setOpen(v);if(v)onOpen?.();else onClose?.();};return <A.Dropdown open={open} onOpenChange={change} trigger={['click']} placement={placement==='bottom-end'?'bottomRight':'bottomLeft'} popupRender={()=> <div className={'ui-dropdown '+(boxClassName||'')} onClick={()=>{if(clickClose)change(false);}}>{typeof children==='function'?children(()=>change(false)):children}</div>}><span className={p.className}>{button}</span></A.Dropdown>;}

type Column<T>={key:string;header?:React.ReactNode;render?:(record:T,index:number)=>React.ReactNode;width?:number;[k:string]:any};
type Addon={kind:string;[k:string]:any};
export function tableOptions(addons:Addon[]=[]){const out:any={};for(const a of addons){if(a.kind==='autotip'){out.loading=a.isLoading;out.locale={emptyText:a.isError?<A.Result status="error" title={a.errorText} extra={a.onRetry?<Button onClick={a.onRetry}>Retry</Button>:undefined}/>:a.emptyText};}if(a.kind==='scrollable')out.scroll={x:a.minWidth,y:a.maxHeight};if(a.kind==='expandable')out.expandable={expandedRowKeys:a.expandedKeys,onExpandedRowsChange:a.onExpandedKeysChange,expandedRowRender:a.render,rowExpandable:a.shouldRecordExpandable};if(a.kind==='selectable')out.rowSelection={selectedRowKeys:a.value,onChange:(keys:any,rows:any)=>a.onChange?.(keys,{records:rows}),getCheckboxProps:(r:any)=>({disabled:a.shouldRecordSelectable?!a.shouldRecordSelectable(r):false})};}return out;}
function TableBase<T extends object>({records=[],recordKey,columns,addons=[],verticalTop,...p}:{records?:T[];recordKey?:string|((r:T)=>React.Key);columns:Column<T>[];addons?:Addon[];verticalTop?:boolean;[k:string]:any}){const opts=tableOptions(addons);return <A.Table<T> {...p} {...opts} pagination={false} dataSource={records} rowKey={recordKey} columns={columns.map(c=>({...c,title:c.header,dataIndex:c.key,render:c.render?(_v:any,r:T,i:number)=>c.render!(r,i):undefined}))} onRow={opts.rowSelection&&addons.find(a=>a.kind==='selectable')?.rowSelect?(r)=>({onClick:()=>{const a=addons.find(a=>a.kind==='selectable')!;const k=typeof recordKey==='function'?recordKey(r):(r as any)[recordKey||'key'];const next=a.value.includes(k)?a.value.filter((v:any)=>v!==k):[...a.value,k];a.onChange?.(next,{records:records.filter(v=>next.includes(typeof recordKey==='function'?recordKey(v):(v as any)[recordKey||'key']))});}}):undefined}/>;}
const addon=(kind:string)=>(p:P):Addon=>({kind,...p});
export const Table=Object.assign(TableBase,{ActionPanel:({children}:P)=><div className="ui-table-actions">{children}</div>,addons:{autotip:addon('autotip'),scrollable:addon('scrollable'),expandable:addon('expandable'),selectable:addon('selectable')}});
export const MetricsBoard=Object.assign(({title,value,unit,infos=[]}:P)=><A.Card><A.Statistic title={title} value={value} suffix={unit}/>{infos.map((v:any,i:number)=><div key={i}>{v}</div>)}</A.Card>,{InfoLabel:Text,InfoKey:Text});
const MenuItem=({title,icon,selected,onClick}:P)=><A.Button className="ui-nav-item" type={selected?'primary':'text'} icon={icon} onClick={onClick} aria-current={selected?'page':undefined}>{title}</A.Button>;
const MenuGroup=({title,children}:P)=><section className="ui-nav-group"><h4>{title}</h4>{children}</section>;
export const Menu=Object.assign(({children,collapsed,onCollapsedChange,collapsable}:P)=><nav onKeyDown={e=>{if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)){const buttons=Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));const i=buttons.indexOf(document.activeElement as HTMLButtonElement);const n=e.key==='Home'?0:e.key==='End'?buttons.length-1:(i+(e.key==='ArrowUp'?-1:1)+buttons.length)%buttons.length;buttons[n]?.focus();e.preventDefault();}}} aria-label="Main navigation" className={collapsed?'ui-nav collapsed':'ui-nav'}>{collapsable&&<A.Button aria-label={collapsed?'Expand navigation':'Collapse navigation'} onClick={()=>onCollapsedChange?.(!collapsed)} icon={collapsed?<MenuUnfoldOutlined/>:<MenuFoldOutlined/>}/ >}{children}</nav>,{Item:MenuItem,Group:MenuGroup});
const Content=Object.assign(({children}:P)=><A.Layout.Content className="ui-content">{children}</A.Layout.Content>,{Body:({children,...p}:P)=><div {...p}>{children}</div>});
export const Layout=Object.assign(({children}:P)=><A.Layout className="ui-layout">{children}</A.Layout>,{Body:({children}:P)=><A.Layout hasSider>{children}</A.Layout>,Sider:({children}:P)=><aside className="ui-sider">{children}</aside>,Content});
export type GuideStep={element?:()=>Element|null;placement?:string;title?:React.ReactNode;description?:React.ReactNode};
export function Guide({visible,steps,startContent,current,onCurrentChange,cancelText,backText,nextText,finishText,startFinishText}:P){const displayed=[startContent,...steps];return <A.Tour open={visible} current={current+1} mask={false} zIndex={10010} onChange={v=>onCurrentChange(v-1,{from:current<0?'start':v<current+1?'back':'next'})} onClose={()=>onCurrentChange(-1,{from:'cancel'})} onFinish={()=>onCurrentChange(-1,{from:'finish'})} steps={displayed.map((s:GuideStep,i:number)=>({title:s.title,description:s.description,target:()=>s.element?.() as HTMLElement,placement:(s.placement||'bottom').replace('-start','Left').replace('-end','Right') as any,prevButtonProps:{children:backText},nextButtonProps:{children:i===0?startFinishText:i===displayed.length-1?finishText:nextText}}))} closeIcon={<span aria-label={cancelText}>×</span>}/>;}
