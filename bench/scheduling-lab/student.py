"""Small supervised scheduling model. NumPy is needed only by fit()."""
from math import exp, tanh

from decisions import FEATURES, candidates
from waves import dot


def fit(rows, hidden=8, two_heads=True):
    import numpy as np

    labels = [label for row in rows for label in row['labels']]
    x = np.array([r['features'] for r in labels], dtype=float)
    speed = np.array([r['speed'] or 0 for r in labels])
    failure = np.array([r['failure'] for r in labels])
    weight = np.array([r['weight'] for r in labels], dtype=float)
    weight /= weight.sum()
    center = weight @ x
    scale = np.maximum(np.sqrt(weight @ ((x-center)**2)), 1e-6)
    x = (x-center)/scale
    rng = np.random.default_rng(731)
    dims = [len(FEATURES)] + ([hidden] if hidden else []) + [2 if two_heads else 1]
    layers = [rng.normal(0, 1/a**.5, (a+1, b)) for a, b in zip(dims, dims[1:])]
    m = [np.zeros_like(w) for w in layers]
    v = [np.zeros_like(w) for w in layers]
    for step in range(1, 301):
        inputs = []
        h = x
        for w in layers:
            inputs.append(h)
            z = h @ w[:-1] + w[-1]
            h = np.tanh(z)
        p = 1 / (1+np.exp(-np.clip(z, -60, 60)))
        grad = np.empty_like(p)
        grad[:, 0] = 2 * (p[:, 0] - speed) * p[:, 0] * (1 - p[:, 0])
        if two_heads:
            grad[:, 0] *= 1 - failure
            grad[:, 1] = p[:, 1] - failure
        grad *= weight[:, None]
        for i in reversed(range(len(layers))):
            w = layers[i]
            dw = np.vstack((inputs[i].T @ grad + .0001*w[:-1], grad.sum(axis=0)))
            if i:
                grad = (grad @ w[:-1].T) * (1 - inputs[i]**2)
            m[i] = .9*m[i] + .1*dw
            v[i] = .999*v[i] + .001*dw**2
            w -= .03 * (m[i]/(1-.9**step)) / (np.sqrt(v[i]/(1-.999**step)) + 1e-8)
    layers[0][:-1] /= scale[:, None]
    layers[0][-1] -= center @ layers[0][:-1]
    return dict(features=FEATURES, layers=[w.T.astype('float32').tolist() for w in layers])


def predict(model, features):
    layers = model['layers']
    h = features
    for layer in layers[:-1]:
        h = [tanh(dot(w, h) + w[-1]) for w in layer]
    outputs = [1/(1+exp(-max(-60., dot(w, h) + w[-1]))) for w in layers[-1]]
    return outputs[0], outputs[1] if len(outputs) > 1 else 0.


def preferred(scores, penalty=1):
    def utility(cap):
        speed, risk = scores[cap]
        return speed * (1-risk) - penalty*risk
    return max(scores, key=utility)


def advice(model, view, penalty=1):
    scores = {cap: predict(model, x) for cap, x in candidates(view).items()}
    cap = preferred(scores, penalty)
    return cap, scores[cap][1]
