"""Build HotHam invocations using registered sources and staged job inputs."""
import ast
import json
from pathlib import Path

from studio_worker.infrastructure.util import contained


CONFIG_ENTRYPOINT = "aimlab-tools/tests/run-config.py"
TRAIN_KEYS = frozenset("""
hamiltonian_type device int_dtype float_dtype orbit basis basis_size Ce Co L_max rc
shuffle optimizer lambda_2 lr new_lr lr_scheduler factor patience threshold gamma
checkpoint_interval epoch seed fix_average magnetism soc first_channel mid_channel
lcaoversion mag_cutoff using_layernorm self_interaction_by_edge longrange
longrange_range longrange_factor band_range delta dos_sigma dos_weight dump_sparseH
e_range nn_split_scale using_dosloss using_element_net using_soc longrange_cutoff
""".split())
DATASET_KEYS = frozenset("""
dft hamiltonian_type orbit L_max rc k_gap magnetism soc residual_H
orbital_cutoff nonlocal_cutoff int_dtype float_dtype
""".split())
BAND_KEYS = frozenset("""
device int_dtype float_dtype valence_electrons spin residual_H band_kpoints_num
band_kpoints_path band_kpoints_pbc dos_kpoints_grid dos_kpoints_use_irreducible_k
dos_sigma dos_energy_range
""".split())


def expand_dataset_inputs(inputs, roots, max_files, max_bytes):
    """Stage a directory through the ordinary immutable file snapshot path."""
    if "source_data" not in inputs:
        return inputs
    source = contained(inputs["source_data"], roots)
    if not source.is_dir():
        raise ValueError("HotHam source_data must be an authorized directory")
    expanded, size = {}, 0
    for item in source.rglob("*"):
        if item.is_symlink():
            raise ValueError("HotHam dataset directories cannot contain symbolic links")
        if item.is_dir():
            continue
        if not item.is_file():
            raise ValueError("HotHam dataset directories may only contain regular files")
        size += item.stat().st_size
        if len(expanded) >= max_files or size > max_bytes:
            raise ValueError("HotHam dataset directory exceeds the input staging limit")
        expanded["source_data/" + item.relative_to(source).as_posix()] = str(item)
    if not expanded:
        raise ValueError("HotHam dataset directory is empty")
    return expanded


# This code runs under the registered Python, including in a scheduler allocation.
# Parameters are passed as JSON to the registered HotHam delivery entrypoint.
LAUNCHER = """
import json, subprocess, sys
from pathlib import Path

job = json.loads(sys.argv[1])
def write_config(filename, data):
    config = Path(filename)
    content = json.dumps(data, indent=2)
    if config.exists() or config.is_symlink():
        if config.is_symlink() or config.read_text(encoding="utf-8") != content:
            raise ValueError("Conflicting HotHam runtime configuration")
    else:
        with config.open("x", encoding="utf-8") as stream:
            stream.write(content)
    return str(config)

if job.get("configuration"):
    config = write_config("hotham-input.yaml", job["configuration"])
    subprocess.run([sys.executable, "-m", "torch.distributed.run", "--standalone",
                    "--nproc_per_node=1", "-m", "hotham.entrypoints.main", config], check=True)
if job.get("script"):
    root = Path(job["repository"]).resolve()
    script = (root / job["script"]).resolve()
    if not script.is_relative_to(root) or not script.is_file():
        raise ValueError("Registered HotHam delivery entrypoint is unavailable")
    task = job["task"]
    config = write_config(("dataset" if task == "datasets" else "band") + ".json", job["parameters"])
    subprocess.run([sys.executable, str(script), task, config], check=True)
"""


def _parameters(values, allowed, required):
    if not isinstance(values, dict) or values.keys() - allowed:
        raise ValueError("Unsupported HotHam parameters")
    missing = required - values.keys()
    if missing:
        raise ValueError("Missing HotHam parameters: " + ", ".join(sorted(missing)))
    for key in ("L_max", "epoch", "band_kpoints_num"):
        if key in values and (type(values[key]) is not int or values[key] < (0 if key == "L_max" else 1)):
            raise ValueError("Invalid HotHam integer parameter: " + key)
    if "orbit" in values and (not isinstance(values["orbit"], dict) or not values["orbit"]):
        raise ValueError("HotHam orbit must map element symbols to orbital lists")
    return values


def validate_invocation(command):
    if command[1:3] != ["-c", LAUNCHER]:
        return
    job = json.loads(command[3])
    if "script" in job:
        root = Path(job["repository"]).resolve()
        script = (root / job["script"]).resolve()
        if not script.is_relative_to(root) or not script.is_file():
            raise ValueError("Registered HotHam delivery entrypoint is unavailable")
        ast.parse(script.read_bytes(), filename=str(script))


def invocation(engine, spec, environment, python):
    assets = spec["inputs"]
    parameters = spec.get("parameters", {})
    job = {}
    if engine == "hotham.train" and "hotham-input.yaml" in assets and "trainset.pth" not in assets:
        return [python, "-m", "torch.distributed.run", "--standalone", "--nproc_per_node=1",
                "-m", "hotham.entrypoints.main", "hotham-input.yaml"]
    if engine == "hotham.datasets":
        if not assets or any(name != "source_data" and not name.startswith("source_data/") for name in assets):
            raise ValueError("Supply one HotHam source_data directory")
        values = _parameters(parameters, DATASET_KEYS, {"dft", "hamiltonian_type", "orbit", "L_max"})
        if values["dft"] not in ("abacus", "openmx") or values["hamiltonian_type"] not in ("lcao", "orthtb"):
            raise ValueError("Select a supported HotHam DFT format and representation")
        if values["hamiltonian_type"] == "orthtb" and "rc" not in values:
            raise ValueError("OrthTB datasets require a neighbor cutoff (rc)")
        if values["hamiltonian_type"] == "lcao" and values["dft"] == "abacus" and not {"orbital_cutoff", "nonlocal_cutoff"} <= values.keys():
            raise ValueError("ABACUS LCAO requires orbital and nonlocal cutoffs from the selected basis and pseudopotentials")
        job.update(script=CONFIG_ENTRYPOINT, task="datasets", parameters={
            "int_dtype": "int64", "float_dtype": "float32", "magnetism": "nonmag",
            "soc": False, "residual_H": False, **values, "trainset": "./source_data", "testset": None,
        })
    elif engine == "hotham.train":
        if "trainset.pth" not in assets:
            raise ValueError("Supply the HotHam training dataset as trainset.pth")
        values = _parameters(parameters, TRAIN_KEYS, {"hamiltonian_type", "orbit", "L_max", "rc", "lr", "epoch"})
        if values["hamiltonian_type"] not in ("lcao", "orthtb"):
            raise ValueError("Select an LCAO or OrthTB model")
        if values["hamiltonian_type"] == "lcao" and not {"first_channel", "mid_channel"} <= values.keys():
            raise ValueError("LCAO training requires first_channel and mid_channel")
        job["configuration"] = {**values, "prediction": 0, "trainset": "trainset.pth", "model_save_path": "model"}
        for name, key in (("testset.pth", "testset"), ("checkpoint.pth", "init_from_checkpoint")):
            if name in assets:
                job["configuration"][key] = name
    else:
        values = _parameters({k: v for k, v in parameters.items() if k != "model_parameters"}, BAND_KEYS,
                             {"spin", "valence_electrons", "band_kpoints_path", "band_kpoints_pbc", "dos_kpoints_grid"})
        if "model.xyz" not in assets:
            raise ValueError("Supply the band structure as model.xyz")
        export = None
        if "model.pth" in assets:
            if "inference.pth" not in assets or "h_pred_0.csr" in assets or "olp.csr" in assets:
                raise ValueError("Checkpoint bands require inference.pth and generate their own H/S matrices")
            model = _parameters(parameters.get("model_parameters"), TRAIN_KEYS - {
                "epoch", "lr", "new_lr", "optimizer", "lambda_2", "shuffle", "lr_scheduler",
                "factor", "patience", "threshold", "gamma", "checkpoint_interval",
            }, {"orbit", "L_max", "rc"})
            representation = model.get("hamiltonian_type", "lcao")
            if representation not in ("lcao", "orthtb"):
                raise ValueError("Select an LCAO or OrthTB model")
            if representation == "lcao" and not {"first_channel", "mid_channel"} <= model.keys():
                raise ValueError("LCAO checkpoint inference requires first_channel and mid_channel")
            export = {"magnetism":"nonmag", "soc":False, "using_soc":False, **model,
                      "hamiltonian_type":representation, "trainset":"inference.pth",
                      "init_from_checkpoint":"model.pth", "model_save_path":"model"}
        elif not {"h_pred_0.csr", "olp.csr"} <= assets.keys():
            raise ValueError("Supply a compatible checkpoint and inference dataset, or existing H/S matrices")
        if values["spin"] not in (1, 2, 4):
            raise ValueError("HotHam spin must be 1, 2 or 4")
        if values["spin"] == 2 and "model.pth" not in assets and "h_pred_1.csr" not in assets:
            raise ValueError("Spin 2 requires the second Hamiltonian matrix")
        if values.get("residual_H") and ("h_0_0.csr" not in assets or values["spin"] == 2 and "h_0_1.csr" not in assets):
            raise ValueError("Residual Hamiltonians require the corresponding baseline matrices")
        job.update(script=CONFIG_ENTRYPOINT, task="band", parameters={
            "device": "cuda", "int_dtype": "int64", "float_dtype": "float32",
            "band_kpoints_num": 45, "dos_kpoints_use_irreducible_k": True,
            "dos_sigma": 0.05, "dos_energy_range": [-2, 2, 400], **values,
            "structure": "model.xyz", "H_pred_0_csr": "h_pred_0.csr", "S_csr": "olp.csr",
        })
        if export is not None:
            job["parameters"]["export"] = export
        for key, name in {"H_pred_1_csr": "h_pred_1.csr", "H_ref_0_csr": "h_ref_0.csr",
                          "H_ref_1_csr": "h_ref_1.csr", "H_0_0_csr": "h_0_0.csr",
                          "H_0_1_csr": "h_0_1.csr"}.items():
            if name in assets or key == "H_pred_1_csr" and values["spin"] == 2:
                job["parameters"][key] = name
    if job.get("script"):
        repository = environment.get("repositories", {}).get("hotham")
        if not repository or not Path(repository).is_absolute():
            raise ValueError("Register the HotHam source checkout in the target environment")
        job["repository"] = repository
    return [python, "-c", LAUNCHER, json.dumps(job, allow_nan=False)]
