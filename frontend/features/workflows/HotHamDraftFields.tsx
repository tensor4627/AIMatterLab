import {useState} from 'react';
import type {StudioRequest} from '../../../contracts/dto/ipc';
import Disclosure from '../../ui/Disclosure';

type Draft = StudioRequest<'conversation.run.prepare'>['spec'];
const dataset = {
 important:'dft hamiltonian_type orbit L_max rc magnetism soc orbital_cutoff nonlocal_cutoff',
 advanced:'int_dtype float_dtype k_gap residual_H',
};
const train = {
 important:'hamiltonian_type orbit rc L_max magnetism soc first_channel mid_channel basis basis_size using_soc lr epoch device',
 advanced:'int_dtype float_dtype shuffle optimizer lambda_2 lr_scheduler factor patience threshold gamma new_lr checkpoint_interval seed Ce Co fix_average lcaoversion mag_cutoff using_layernorm self_interaction_by_edge longrange longrange_range longrange_factor longrange_cutoff band_range delta dos_sigma dos_weight dump_sparseH e_range nn_split_scale using_dosloss using_element_net',
};
const band = {
 important:'spin valence_electrons band_kpoints_path band_kpoints_pbc dos_kpoints_grid',
 advanced:'device int_dtype float_dtype band_kpoints_num dos_kpoints_use_irreducible_k dos_sigma dos_energy_range residual_H',
};
const texts = new Set('dft hamiltonian_type magnetism device int_dtype float_dtype optimizer lr_scheduler band_kpoints_path'.split(' '));

function Parameter({name,value,disabled,onChange}:{name:string;value:unknown;disabled:boolean;onChange:(value:unknown)=>void}){
 const [error,setError]=useState(false);
 const initial=value===undefined?'':typeof value==='string'&&texts.has(name)?value:JSON.stringify(value);
 return <label>{name}<input disabled={disabled} defaultValue={initial} aria-invalid={error} onBlur={event=>{
  const text=event.currentTarget.value.trim();
  try{
   const next=text===''?undefined:texts.has(name)?text:JSON.parse(text);
   setError(false);if(JSON.stringify(next)!==JSON.stringify(value))onChange(next);
  }catch{setError(true);}
 }}/>{error&&<small role="alert">请输入 JSON 数值、布尔值、数组或对象</small>}</label>;
}

export default function HotHamDraftFields({draft,disabled,onChange}:{draft:Draft;disabled:boolean;onChange:(draft:Draft)=>void}){
 const isDataset=draft.engine==='hotham.datasets',isBand=draft.engine==='hotham.band';
 const fields=isDataset?dataset:isBand?band:train;
 const representation=draft.parameters.hamiltonian_type;
 const dft=draft.parameters.dft;
 const model=draft.parameters.model_parameters as Record<string,unknown>|undefined;
 const usesModel=isBand&&!!draft.inputs['model.pth'];
 const assets=isDataset?['source_data']:isBand?['model.xyz','model.pth',
  ...(usesModel?['inference.pth']:['h_pred_0.csr','h_pred_1.csr','olp.csr']),
  'h_ref_0.csr','h_ref_1.csr','h_0_0.csr','h_0_1.csr']:['trainset.pth','testset.pth','checkpoint.pth'];
 function setField(name:string,value:unknown,modelField:boolean){
  const parameters={...draft.parameters};
  const target=modelField?{...model}:parameters;
  if(value===undefined)delete target[name];
  else target[name]=value;
  if(modelField)parameters.model_parameters=target;
  onChange({...draft,parameters});
 }
 function group(names:string,modelField=false){
  const selectedRepresentation=modelField?model?.hamiltonian_type:representation;
  const visible=names.split(' ').filter(name=>{
   if(isDataset&&['rc','k_gap'].includes(name))return representation!=='lcao';
   if(isDataset&&['orbital_cutoff','nonlocal_cutoff'].includes(name))return representation!=='orthtb'&&dft!=='openmx';
   if(isDataset&&['magnetism','soc','residual_H'].includes(name))return representation!=='orthtb';
   if((modelField||!isBand&&!isDataset)&&['basis','basis_size','Ce','Co','using_soc'].includes(name))return selectedRepresentation!=='lcao';
   if((modelField||!isBand&&!isDataset)&&['first_channel','mid_channel','lcaoversion'].includes(name))return selectedRepresentation!=='orthtb';
   return true;
  });
  return <div className="form-grid">{visible.map(name=>{
   const value=(modelField?model:draft.parameters)?.[name];
   return <Parameter key={name+':'+JSON.stringify(value)} name={name} value={value} disabled={disabled}
    onChange={value=>setField(name,value,modelField)}/>;
  })}</div>;
 }
 return <section aria-label="HotHam 输入与参数">
  <div className="form-grid">{assets.map(name=><label key={name}>{name==='source_data'?'DFT 数据目录':name==='model.pth'?'模型检查点（可选）':name}
   <input disabled={disabled} value={draft.inputs[name]??''} onChange={event=>{
    const inputs={...draft.inputs},value=event.currentTarget.value;
    if(value)inputs[name]=value;
    else delete inputs[name];
    onChange({...draft,inputs});
   }}/></label>)}</div>
  <h3>主要参数</h3>
  {group(fields.important)}
  <Disclosure summary="次要参数">{group(fields.advanced)}</Disclosure>
  {usesModel&&<Disclosure summary="模型参数" forceOpen>
   {group('hamiltonian_type orbit rc L_max magnetism soc first_channel mid_channel basis basis_size using_soc',true)}
   <Disclosure summary="次要模型参数">{group('device int_dtype float_dtype Ce Co lcaoversion using_layernorm self_interaction_by_edge using_element_net mag_cutoff longrange longrange_range longrange_factor longrange_cutoff',true)}</Disclosure>
  </Disclosure>}
 </section>;
}
