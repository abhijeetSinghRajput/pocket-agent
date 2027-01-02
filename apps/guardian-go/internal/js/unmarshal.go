package js

import (
	"fmt"
	"math"
	"reflect"
)

var anyType = reflect.TypeOf((*any)(nil)).Elem()

// Unmarshal stores a value of this package (from Parse) in the Go value dst points to. It is
// the reverse of ToValue for typed data the Go Guardian keeps (its memory, fixture inputs):
// structs by their `js` tags, pointers (nil for a missing property or null), slices, strings,
// bools, numbers (integers must be whole), any (the value as is) and *Object. Unknown
// properties are ignored. A type that does not fit is an error.
func Unmarshal(v any, dst any) error {
	rv := reflect.ValueOf(dst)
	if rv.Kind() != reflect.Pointer || rv.IsNil() {
		return fmt.Errorf("js: Unmarshal needs a non-nil pointer")
	}
	return unmarshal(v, rv.Elem(), "value")
}

func unmarshal(v any, dst reflect.Value, at string) error {
	if dst.Type() == anyType {
		if v != nil {
			dst.Set(reflect.ValueOf(v))
		} else {
			dst.Set(reflect.Zero(dst.Type()))
		}
		return nil
	}
	if dst.Type() == objectType {
		switch x := v.(type) {
		case nil, UndefinedType:
			dst.Set(reflect.Zero(dst.Type()))
			return nil
		case *Object:
			dst.Set(reflect.ValueOf(x))
			return nil
		}
		return fmt.Errorf("js: %s: want an object, got %s", at, TypeOf(v))
	}
	if dst.Kind() == reflect.Pointer {
		switch v.(type) {
		case nil, UndefinedType:
			dst.Set(reflect.Zero(dst.Type()))
			return nil
		}
		p := reflect.New(dst.Type().Elem())
		if err := unmarshal(v, p.Elem(), at); err != nil {
			return err
		}
		dst.Set(p)
		return nil
	}
	mismatch := func(want string) error {
		return fmt.Errorf("js: %s: want %s, got %s", at, want, TypeOf(v))
	}
	switch dst.Kind() {
	case reflect.String:
		s, ok := v.(string)
		if !ok {
			return mismatch("a string")
		}
		dst.SetString(s)
	case reflect.Bool:
		b, ok := v.(bool)
		if !ok {
			return mismatch("a boolean")
		}
		dst.SetBool(b)
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		f, ok := v.(float64)
		if !ok || f != math.Trunc(f) || math.IsInf(f, 0) {
			return mismatch("an integer")
		}
		dst.SetInt(int64(f))
	case reflect.Float32, reflect.Float64:
		f, ok := v.(float64)
		if !ok {
			return mismatch("a number")
		}
		dst.SetFloat(f)
	case reflect.Slice:
		a, ok := v.([]any)
		if !ok {
			return mismatch("an array")
		}
		s := reflect.MakeSlice(dst.Type(), len(a), len(a))
		for i, e := range a {
			if err := unmarshal(e, s.Index(i), fmt.Sprintf("%s[%d]", at, i)); err != nil {
				return err
			}
		}
		dst.Set(s)
	case reflect.Struct:
		o, ok := v.(*Object)
		if !ok {
			return mismatch("an object")
		}
		t := dst.Type()
		for i := 0; i < t.NumField(); i++ {
			f := t.Field(i)
			if !f.IsExported() {
				continue
			}
			name, _, skip := fieldTag(f)
			if skip {
				continue
			}
			fv, present := o.Get(name)
			if !present {
				continue
			}
			if err := unmarshal(fv, dst.Field(i), at+"."+name); err != nil {
				return err
			}
		}
	default:
		return fmt.Errorf("js: %s: cannot store into %s", at, dst.Type())
	}
	return nil
}
