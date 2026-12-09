# Generated from contracts/tools/engine-parameter-display.json by sync-tool-contracts.mjs.
import json

PARAMETER_DISPLAY = json.loads(r'''{
  "schema_version": 1,
  "scope": "Display only. Use exact saved field paths or exact declared aliases. Higher priority appears first; advanced selects the secondary tier. Do not manufacture a field, value, requirement, alias or execution default.",
  "engines": {
    "trajectory.density": {
      "files": {"priority": 100, "advanced": false},
      "engine": {"priority": 20, "advanced": true}
    },
    "gpumd.neb": {
      "neb.initial_file": {"priority": 100, "advanced": false},
      "neb.final_file": {"priority": 95, "advanced": false},
      "neb.structure_files": {"priority": 94, "advanced": false},
      "neb.force_tolerance": {"priority": 90, "advanced": false},
      "files": {"priority": 80, "advanced": false},
      "neb.max_steps": {"priority": 90, "advanced": true},
      "neb.optimizer": {"priority": 80, "advanced": true},
      "neb.climb": {"priority": 70, "advanced": true},
      "neb.cell_mode": {"priority": 60, "advanced": true},
      "engine": {"priority": 20, "advanced": true}
    },
    "gpumd.md": {
      "structure_file": {"priority": 100, "advanced": false},
      "potential_file": {"priority": 96, "advanced": false},
      "temperature_K": {"priority": 92, "advanced": false},
      "temperature": {"priority": 92, "advanced": false},
      "dynamics.temperature_K": {"priority": 92, "advanced": false},
      "md.temperature_K": {"priority": 92, "advanced": false},
      "files": {"priority": 85, "advanced": false},
      "ensemble": {"priority": 80, "advanced": true},
      "time_step_fs": {"priority": 70, "advanced": true},
      "steps": {"priority": 60, "advanced": true},
      "control_file": {"priority": 50, "advanced": true},
      "engine": {"priority": 20, "advanced": true}
    },
    "pydyn.md": {
      "structure_file": {"priority": 100, "advanced": false},
      "potential_file": {"priority": 96, "advanced": false},
      "temperature_K": {"priority": 92, "advanced": false},
      "temperature": {"priority": 92, "advanced": false},
      "dynamics.temperature_K": {"priority": 92, "advanced": false},
      "files": {"priority": 85, "advanced": false},
      "ensemble": {"priority": 80, "advanced": true},
      "time_step_fs": {"priority": 70, "advanced": true},
      "steps": {"priority": 60, "advanced": true},
      "engine": {"priority": 20, "advanced": true}
    },
    "nep.train": {
      "training.train_file": {"priority": 100, "advanced": false},
      "training.test_file": {"priority": 96, "advanced": false},
      "training.config": {"priority": 92, "advanced": false},
      "files": {"priority": 88, "advanced": false},
      "engine": {"priority": 20, "advanced": true}
    },
    "nep.eval": {
      "model_file": {"priority": 100, "advanced": false},
      "dataset_file": {"priority": 95, "advanced": false},
      "files": {"priority": 88, "advanced": false},
      "engine": {"priority": 20, "advanced": true}
    },
    "nep.analyze": {
      "files": {"priority": 100, "advanced": false},
      "engine": {"priority": 20, "advanced": true}
    },
    "hotpp.train": {
      "training.config": {"priority": 100, "advanced": false},
      "training.train_file": {"priority": 96, "advanced": false},
      "training.epochs": {"priority": 92, "advanced": false},
      "files": {"priority": 88, "advanced": false},
      "checkpoint": {"priority": 80, "advanced": true},
      "training.batch_size": {"priority": 75, "advanced": true},
      "engine": {"priority": 20, "advanced": true}
    },
    "hotpp.eval": {
      "model_file": {"priority": 100, "advanced": false},
      "dataset_file": {"priority": 96, "advanced": false},
      "files": {"priority": 85, "advanced": false},
      "engine": {"priority": 20, "advanced": true}
    },
    "hotpp.export": {
      "model_file": {"priority": 100, "advanced": false},
      "symbols": {"priority": 96, "advanced": false},
      "files": {"priority": 85, "advanced": false},
      "engine": {"priority": 20, "advanced": true}
    },
    "pygas.reweight": {
      "bias_file": {"priority": 100, "advanced": false},
      "files": {"priority": 95, "advanced": false},
      "engine": {"priority": 20, "advanced": true}
    },
    "pygas.opes-reweight": {
      "files": {"priority": 100, "advanced": false},
      "engine": {"priority": 20, "advanced": true}
    },
    "pygas.build": {
      "family": {"priority": 100, "advanced": false},
      "cv_definition": {"priority": 96, "advanced": false},
      "atom_selection": {"priority": 92, "advanced": false},
      "cv_units": {"priority": 90, "advanced": true},
      "pbc_convention": {"priority": 86, "advanced": true},
      "cutoff": {"priority": 82, "advanced": true},
      "files": {"priority": 70, "advanced": true},
      "output_file": {"priority": 60, "advanced": true},
      "engine": {"priority": 20, "advanced": true}
    },
    "bias.validate": {
      "bias_file": {"priority": 100, "advanced": false},
      "structure_file": {"priority": 96, "advanced": false},
      "mode": {"priority": 92, "advanced": false},
      "cv_size": {"priority": 90, "advanced": true},
      "cutoff": {"priority": 86, "advanced": true},
      "atom_selection": {"priority": 82, "advanced": true},
      "validation_history": {"priority": 76, "advanced": true},
      "validation.fd_step": {"priority": 70, "advanced": true},
      "validation.fd_atol": {"priority": 68, "advanced": true},
      "files": {"priority": 60, "advanced": true},
      "engine": {"priority": 20, "advanced": true}
    },
    "gpumd.sampling": {
      "bias_file": {"priority": 100, "advanced": false},
      "structure_file": {"priority": 96, "advanced": false},
      "dynamics.temperature_K": {"priority": 92, "advanced": false},
      "mode": {"priority": 88, "advanced": true},
      "dynamics.dt_fs": {"priority": 90, "advanced": true},
      "dynamics.steps": {"priority": 88, "advanced": true},
      "cv_size": {"priority": 86, "advanced": true},
      "cutoff": {"priority": 84, "advanced": true},
      "atom_selection": {"priority": 82, "advanced": true},
      "dynamics.cv_log_interval": {"priority": 65, "advanced": true},
      "dynamics.cv_storage_interval": {"priority": 63, "advanced": true},
      "dynamics.cv_change_interval": {"priority": 61, "advanced": true},
      "dynamics.dump_thermo": {"priority": 55, "advanced": true},
      "dynamics.dump_restart": {"priority": 53, "advanced": true},
      "dynamics.dump_exyz": {"priority": 51, "advanced": true},
      "validation_history": {"priority": 76, "advanced": true},
      "validation.fd_step": {"priority": 70, "advanced": true},
      "validation.fd_atol": {"priority": 68, "advanced": true},
      "files": {"priority": 60, "advanced": true},
      "engine": {"priority": 20, "advanced": true}
    },
    "pydyn.sampling": {
      "bias_file": {"priority": 100, "advanced": false},
      "structure_file": {"priority": 96, "advanced": false},
      "mode": {"priority": 92, "advanced": false},
      "dynamics.temperature_K": {"priority": 88, "advanced": true},
      "cv_size": {"priority": 86, "advanced": true},
      "cutoff": {"priority": 84, "advanced": true},
      "atom_selection": {"priority": 82, "advanced": true},
      "validation_history": {"priority": 76, "advanced": true},
      "validation.fd_step": {"priority": 70, "advanced": true},
      "validation.fd_atol": {"priority": 68, "advanced": true},
      "files": {"priority": 60, "advanced": true},
      "engine": {"priority": 20, "advanced": true}
    },
    "hotham.datasets": {
      "dft": {"priority": 99, "advanced": false},
      "hamiltonian_type": {"priority": 98, "advanced": false},
      "orbit": {"priority": 97, "advanced": false},
      "L_max": {"priority": 96, "advanced": false},
      "rc": {"priority": 95, "advanced": false},
      "magnetism": {"priority": 94, "advanced": false},
      "soc": {"priority": 93, "advanced": false},
      "orbital_cutoff": {"priority": 92, "advanced": false},
      "nonlocal_cutoff": {"priority": 91, "advanced": false},
      "files": {"priority": 100, "advanced": false},
      "int_dtype": {"priority": 60, "advanced": true},
      "float_dtype": {"priority": 60, "advanced": true},
      "k_gap": {"priority": 60, "advanced": true},
      "residual_H": {"priority": 60, "advanced": true},
      "engine": {"priority": 20, "advanced": true}
    },
    "hotham.train": {
      "hamiltonian_type": {"priority": 99, "advanced": false},
      "orbit": {"priority": 98, "advanced": false},
      "rc": {"priority": 97, "advanced": false},
      "L_max": {"priority": 96, "advanced": false},
      "magnetism": {"priority": 95, "advanced": false},
      "soc": {"priority": 94, "advanced": false},
      "first_channel": {"priority": 93, "advanced": false},
      "mid_channel": {"priority": 92, "advanced": false},
      "basis": {"priority": 91, "advanced": false},
      "basis_size": {"priority": 90, "advanced": false},
      "lr": {"priority": 89, "advanced": false},
      "epoch": {"priority": 88, "advanced": false},
      "device": {"priority": 87, "advanced": false},
      "files": {"priority": 100, "advanced": false},
      "optimizer": {"priority": 60, "advanced": true},
      "checkpoint_interval": {"priority": 60, "advanced": true},
      "seed": {"priority": 60, "advanced": true},
      "lr_scheduler": {"priority": 60, "advanced": true},
      "int_dtype": {"priority": 60, "advanced": true},
      "float_dtype": {"priority": 60, "advanced": true},
      "longrange": {"priority": 60, "advanced": true},
      "engine": {"priority": 20, "advanced": true}
    },
    "hotham.band": {
      "model_parameters": {"priority": 99, "advanced": false},
      "spin": {"priority": 98, "advanced": false},
      "valence_electrons": {"priority": 97, "advanced": false},
      "band_kpoints_path": {"priority": 96, "advanced": false},
      "band_kpoints_pbc": {"priority": 95, "advanced": false},
      "dos_kpoints_grid": {"priority": 94, "advanced": false},
      "files": {"priority": 100, "advanced": false},
      "int_dtype": {"priority": 60, "advanced": true},
      "float_dtype": {"priority": 60, "advanced": true},
      "device": {"priority": 60, "advanced": true},
      "band_kpoints_num": {"priority": 60, "advanced": true},
      "dos_kpoints_use_irreducible_k": {"priority": 60, "advanced": true},
      "dos_sigma": {"priority": 60, "advanced": true},
      "dos_energy_range": {"priority": 60, "advanced": true},
      "residual_H": {"priority": 60, "advanced": true},
      "engine": {"priority": 20, "advanced": true}
    }
  }
}''')
