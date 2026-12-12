export const RUST_STARTER_SOURCE = `#![no_std]

use core::panic::PanicInfo;
use core::ptr;

#[panic_handler]
fn panic(_info: &PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[no_mangle]
pub extern "C" fn step(action: i32, x: i32, y: i32) {
    for row in 0..72u32 {
        for column in 0..96u32 {
            let red = (column.wrapping_mul(2).wrapping_add(x as u32)) & 255;
            let green = (row.wrapping_mul(3).wrapping_add(y as u32)) & 255;
            let blue = (64u32.wrapping_add(action as u32)) & 255;
            let rgba = 0xff000000 | (blue << 16) | (green << 8) | red;
            let address = ((row * 96 + column) * 4) as usize;
            // The first 96 × 72 × 4 bytes of imported Wasm memory are the framebuffer.
            unsafe { ptr::write_volatile(ptr::without_provenance_mut::<u32>(address), rgba) };
        }
    }
}
`;
