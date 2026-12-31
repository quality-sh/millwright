#[path = "../../../bench/scheduling-lab/joint/controller.rs"]
mod controller;
#[path = "../../../bench/scheduling-lab/productive/controller.rs"]
mod productive;
use controller::{Controller, Reading};
use std::cell::RefCell;

thread_local! {
    static POLICY: RefCell<Controller> = RefCell::default();
    static FEEDBACK: RefCell<productive::Controller> = RefCell::default();
}

#[no_mangle]
pub extern "C" fn pilot(cores: f64, limit: usize) -> usize {
    productive::Controller::start(cores, limit)
}

#[no_mangle]
pub extern "C" fn feedback(
    limit: usize,
    now: f64,
    width: usize,
    active: usize,
    done: usize,
    memory: f64,
    age: f64,
    cpu: f64,
    total: f64,
    compare: bool,
) -> usize {
    let reading = productive::Reading {
        limit,
        now,
        width,
        active,
        done,
        memory,
        age,
        cpu,
        total,
    };
    FEEDBACK.with(|controller| controller.borrow_mut().target(reading, compare))
}

#[no_mangle]
pub extern "C" fn start(cores: f64, limit: usize) -> usize {
    Controller::start(cores, limit)
}

#[no_mangle]
pub extern "C" fn target(
    limit: usize,
    second: u32,
    width: usize,
    active: usize,
    done: usize,
    memory: f64,
    age: f64,
    stall: f64,
) -> usize {
    POLICY.with(|policy| {
        policy.borrow_mut().target(Reading {
            limit,
            second: second.into(),
            width,
            active,
            done,
            memory,
            age,
            stall,
        })
    })
}

#[no_mangle]
pub extern "C" fn choose(cores: f64, local: usize, mask: u32, count: usize) -> usize {
    let flags: [bool; 32] = std::array::from_fn(|i| mask & (1 << i) != 0);
    Controller::choose(cores, local, &flags[..count]).unwrap()
}
