//! Prints what MachLume Studio reads about an Ollama model and Ollama's engine configuration:
//! `cargo run --example ollama -- llama3:latest`.

use machlume_studio_lib::workload;

fn main() {
    let name = std::env::args().nth(1).unwrap_or_else(|| "llama3:latest".into());
    match workload::model_facts(&name) {
        Ok(f) => println!("{}", serde_json::to_string_pretty(&serde_json::json!({
            "name": f.name, "architecture": f.architecture, "layers": f.layers, "dModel": f.d_model, "heads": f.heads, "kvHeads": f.kv_heads,
            "headDim": f.head_dim, "dFfn": f.d_ffn, "vocab": f.vocab, "opBytes": f.op_bytes, "layerTypes": f.layer_types, "headType": f.head_type,
            "headTied": f.head_tied, "opParams": f.op_params, "attnDims": f.attn_dims, "qkvBias": f.qkv_bias, "qkNorm": f.qk_norm, "normsPerLayer": f.norms_per_layer, "experts": f.experts, "blob": f.blob,
        })).unwrap()),
        Err(e) => println!("model facts: {e}"),
    }
    println!("engine config: {:#?}", workload::engine_config(0));
}
